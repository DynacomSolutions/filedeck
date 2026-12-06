import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync, closeSync, copyFileSync, constants, createReadStream, existsSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync,
  realpathSync, renameSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { escapeIdentifier } from "pg";
import { loadPostgresConnection } from "./config.ts";
import { migrations, HUB_SCHEMA } from "./hub-store/schema.ts";
import { createPostgresDatabase, schemaVersions, type PostgresDatabase, type PostgresSession } from "./hub-store/postgres.ts";
import { SqliteWriteUnavailable } from "./hub-store/sqlite-fence.ts";
import { sqliteWriteFence } from "./readonly.ts";
import {
  transferMappings, type StoreMapping, type TransferContext, type TransferTable, type Value,
} from "./hub-store-transfer-mappings.ts";

/**
 * Import a fenced SQLite hub database set into Postgres, export Postgres back to SQLite files, and prove both
 * directions with a manifest of row counts and per-row and per-table SHA-256 checksums.
 *
 * Exit codes: 0 verified, 1 mismatch (data, checksum or decryption, or a conflict found by `import --dry-run`), 2 usage, fence or connection error.
 * The tool prints counts, truncated checksums and fixed error texts only. It never prints a row value.
 */

export const EXIT_VERIFIED = 0;
export const EXIT_MISMATCH = 1;
export const EXIT_USAGE = 2;

/** A message of this class is fixed text that is safe to print. */
export class TransferError extends Error {
  constructor(message: string, readonly exit: 1 | 2 = EXIT_USAGE) {
    super(message);
  }
}

export interface TransferHooks {
  /** Test hook, called after each committed import batch. Throw to simulate an interruption. */
  afterBatch?: (table: string, batches: number) => void;
  /** Test seam: replaces the hard link that puts an exported file in place. */
  link?: (from: string, to: string) => void;
  /** Test hook, called after a new manifest file is written and before it is read back. Change the file to simulate a bad write. */
  afterManifestWrite?: (file: string) => void;
}

export interface TransferIo {
  env: NodeJS.ProcessEnv;
  out: (line: string) => void;
  hooks?: TransferHooks;
  /** Test seam: open the database for a connection setting name instead of reading the environment. */
  postgres?: (setting: string) => PostgresDatabase;
}

/* --------------------------------------------------------- canonical values */

type Row = Value[];

function quote(name: string): string {
  return escapeIdentifier(name);
}

function sqliteQuote(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

function normalise(table: TransferTable, index: number, raw: unknown): Value {
  const column = table.columns[index]!;
  const bad = () => new TransferError(`Unexpected value type in ${table.name}.${column.pg}`, EXIT_MISMATCH);
  if (raw === null || raw === undefined) {
    if (!column.nullable) throw bad();
    return null;
  }
  switch (column.type) {
    case "text":
      if (typeof raw !== "string") throw bad();
      return raw;
    case "int":
      if (typeof raw === "bigint") return raw;
      if (typeof raw === "number" && Number.isSafeInteger(raw)) return BigInt(raw);
      if (typeof raw === "string" && /^-?\d{1,19}$/.test(raw)) return BigInt(raw);
      throw bad();
    case "bool":
      if (typeof raw === "boolean") return raw;
      if (raw === 0n || raw === 0) return false;
      if (raw === 1n || raw === 1) return true;
      throw bad();
    case "blob":
      if (!(raw instanceof Uint8Array)) throw bad();
      return Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
  }
}

function lengthPrefixed(tag: string, bytes: Uint8Array): Buffer {
  const head = Buffer.alloc(5);
  head.write(tag, 0, "latin1");
  head.writeUInt32BE(bytes.byteLength, 1);
  return Buffer.concat([head, bytes]);
}

/** One byte tag per value, so a null, an empty string and a zero differ. Text keeps its UTF-8 bytes. */
function encodeValue(value: Value): Buffer {
  if (value === null) return Buffer.from("N");
  if (typeof value === "string") return lengthPrefixed("T", Buffer.from(value, "utf8"));
  if (typeof value === "bigint") return lengthPrefixed("I", Buffer.from(value.toString(), "latin1"));
  if (typeof value === "boolean") return Buffer.from(value ? "B1" : "B0");
  return lengthPrefixed("X", value);
}

const sha256 = (...parts: (Buffer | string)[]): string => {
  const hash = createHash("sha256");
  for (const part of parts) hash.update(part);
  return hash.digest("hex");
};

/* ----------------------------------------------------------------- manifest */

export interface TableDigest {
  count: number;
  /** Column names and types. A mapping change shows up as a checksum change. */
  columns: string;
  checksum: string;
  /** Hash of the key columns to hash of the whole row. No row value is stored. */
  rows: Record<string, string>;
  /** Rows that failed the in-memory check (vault decryption). */
  failures?: number;
}

export interface FileDigest {
  bytes: number;
  sha256: string;
}

/** A database file and its `-wal`, `-shm` and `-journal` sidecars. A sidecar that is absent is null. */
export interface FileState extends FileDigest {
  sidecars: Record<string, FileDigest | null>;
}

export interface Manifest {
  format: 1;
  kind: "filedeck-hub-transfer-manifest";
  origin: "sqlite" | "postgres";
  stores: string[];
  files?: Record<string, FileState>;
  tables: Record<string, TableDigest>;
}

const columnSignature = (table: TransferTable) => table.columns.map((c) => `${c.pg}:${c.type}${c.nullable ? "?" : ""}`).join(",");

class DigestBuilder {
  private readonly rows = new Map<string, string>();
  private failures = 0;
  private readonly keyIndexes: number[];

  constructor(private readonly table: TransferTable, private readonly context: TransferContext) {
    this.keyIndexes = table.key.map((name) => table.columns.findIndex((c) => c.pg === name));
    if (this.keyIndexes.some((i) => i < 0)) throw new Error(`Mapping ${table.name} names an unknown key column`);
  }

  add(row: Row): void {
    const encoded = row.map(encodeValue);
    const keyHash = sha256(...this.keyIndexes.map((i) => encoded[i]!));
    if (this.rows.has(keyHash)) throw new TransferError(`Duplicate key in ${this.table.name}`, EXIT_MISMATCH);
    this.rows.set(keyHash, sha256(...encoded));
    if (this.table.check) {
      const record: Record<string, Value> = {};
      this.table.columns.forEach((column, i) => { record[column.pg] = row[i]!; });
      let ok: boolean;
      try {
        ok = this.table.check(record, this.context);
      } catch {
        throw new TransferError("FILEDECK_VAULT_KEY or FILEDECK_VAULT_KEY_FILE is required to verify vault decryption");
      }
      if (!ok) this.failures++;
    }
  }

  finish(): TableDigest {
    const columns = columnSignature(this.table);
    const hash = createHash("sha256").update(`${this.table.name}\0${columns}\0${this.rows.size}\n`);
    for (const key of [...this.rows.keys()].sort()) hash.update(key).update(this.rows.get(key)!);
    const rows: Record<string, string> = {};
    for (const key of [...this.rows.keys()].sort()) rows[key] = this.rows.get(key)!;
    return {
      count: this.rows.size, columns, checksum: hash.digest("hex"), rows,
      ...(this.table.check ? { failures: this.failures } : {}),
    };
  }
}

export interface TableDiff {
  missing: number;
  extra: number;
  changed: number;
  match: boolean;
}

export function diffDigests(expected: TableDigest | undefined, actual: TableDigest | undefined): TableDiff {
  const exp = expected?.rows ?? {};
  const act = actual?.rows ?? {};
  let missing = 0, extra = 0, changed = 0;
  for (const key of Object.keys(exp)) {
    if (!(key in act)) missing++;
    else if (act[key] !== exp[key]) changed++;
  }
  for (const key of Object.keys(act)) if (!(key in exp)) extra++;
  const match = !!expected && !!actual && missing + extra + changed === 0 &&
    expected.count === actual.count && expected.checksum === actual.checksum && expected.columns === actual.columns;
  return { missing, extra, changed, match };
}

function manifestId(manifest: Manifest): string {
  return sha256(JSON.stringify(Object.entries(manifest.tables).map(([name, t]) => [name, t.count, t.checksum])));
}

/* ------------------------------------------------------------------ readers */

type Batches = AsyncIterable<Row[]>;

interface TableReader {
  rows(table: TransferTable): Batches;
}

const BATCH = 500;

class SqliteReader implements TableReader {
  constructor(private readonly dbs: Map<string, DatabaseSync>, private readonly storeOf: Map<string, string>) {}

  async *rows(table: TransferTable): Batches {
    const db = this.dbs.get(this.storeOf.get(table.name)!)!;
    const exists = db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(table.sqlite);
    if (!exists) {
      if (table.optional) return;
      throw new TransferError(`SQLite table ${table.sqlite} is missing`);
    }
    const present = new Set((db.prepare(`PRAGMA table_info(${sqliteQuote(table.sqlite)})`).all() as { name: string }[]).map((c) => c.name));
    const absent = new Map<number, Value>();
    const select = table.columns.map((column, i) => {
      const name = column.sqlite ?? column.pg;
      if (present.has(name)) return `${sqliteQuote(name)} AS c${i}`;
      if (!("absent" in column)) throw new TransferError(`SQLite column ${table.sqlite}.${name} is missing`);
      absent.set(i, column.absent ?? null);
      return `NULL AS c${i}`;
    }).join(", ");
    const order = table.key.map((name) => sqliteQuote(table.columns.find((c) => c.pg === name)!.sqlite ?? name)).join(", ");
    const statement = db.prepare(`SELECT ${select} FROM ${table.sqliteSource ?? sqliteQuote(table.sqlite)} ORDER BY ${order}`);
    statement.setReadBigInts(true);
    let batch: Row[] = [];
    for (const raw of statement.iterate() as Iterable<Record<string, unknown>>) {
      batch.push(table.columns.map((_, i) => normalise(table, i, absent.has(i) ? absent.get(i) : raw[`c${i}`])));
      if (batch.length >= BATCH) {
        yield batch;
        batch = [];
      }
    }
    if (batch.length) yield batch;
  }
}

const pgCast = { text: "text", int: "bigint", bool: "boolean", blob: "bytea" } as const;

/** Convert a normalised value to a query parameter. */
function parameter(value: Value): unknown {
  return typeof value === "bigint" ? value.toString() : value;
}

class PostgresReader implements TableReader {
  constructor(private readonly session: PostgresSession, private readonly pageSize = 2000) {}

  async *rows(table: TransferTable): Batches {
    const columns = table.columns.map((c) => quote(c.pg)).join(", ");
    const keys = table.key.map(quote).join(", ");
    const keyIndexes = table.key.map((name) => table.columns.findIndex((c) => c.pg === name));
    let last: Value[] | undefined;
    for (;;) {
      const conditions: string[] = [];
      if (table.pgWhere) conditions.push(`(${table.pgWhere})`);
      const params: unknown[] = [];
      if (last) {
        const casts = last.map((value, i) => {
          params.push(parameter(value));
          return `$${i + 1}::${pgCast[table.columns[keyIndexes[i]!]!.type]}`;
        });
        conditions.push(`(${keys}) > (${casts.join(", ")})`);
      }
      const { rows } = await this.session.query<Record<string, unknown>>(
        `SELECT ${columns} FROM ${HUB_SCHEMA}.${quote(table.pg)} ${conditions.length ? `WHERE ${conditions.join(" AND ")}` : ""} ORDER BY ${keys} LIMIT ${this.pageSize}`,
        params,
      );
      if (rows.length === 0) return;
      const batch = rows.map((raw) => table.columns.map((c, i) => normalise(table, i, raw[c.pg])));
      yield batch;
      last = keyIndexes.map((i) => batch.at(-1)![i]!);
      if (rows.length < this.pageSize) return;
    }
  }
}

async function digestTables(
  tables: TransferTable[], reader: TableReader, context: TransferContext, tee?: (table: TransferTable, rows: Row[]) => void,
): Promise<Record<string, TableDigest>> {
  const out: Record<string, TableDigest> = {};
  for (const table of tables) {
    const builder = new DigestBuilder(table, context);
    for await (const batch of reader.rows(table)) {
      tee?.(table, batch);
      for (const row of batch) builder.add(row);
    }
    out[table.name] = builder.finish();
  }
  return out;
}

/* -------------------------------------------------------------- SQLite side */

function openImmutable(file: string): DatabaseSync {
  const url = pathToFileURL(file);
  url.searchParams.set("immutable", "1");
  return new DatabaseSync(url, { readOnly: true });
}

const SIDECARS = ["-wal", "-shm", "-journal"] as const;

async function fileDigest(file: string): Promise<FileDigest> {
  const hash = createHash("sha256");
  let bytes = 0;
  for await (const chunk of createReadStream(file) as AsyncIterable<Buffer>) {
    hash.update(chunk);
    bytes += chunk.length;
  }
  return { bytes, sha256: hash.digest("hex") };
}

/** Digest the database file, and record the digest or the absence of each sidecar. */
async function fileState(file: string): Promise<FileState> {
  const sidecars: Record<string, FileDigest | null> = {};
  for (const suffix of SIDECARS) {
    sidecars[suffix] = statSync(`${file}${suffix}`, { throwIfNoEntry: false }) ? await fileDigest(`${file}${suffix}`) : null;
  }
  return { ...(await fileDigest(file)), sidecars };
}

async function fileStates(files: Map<string, string>): Promise<Record<string, FileState>> {
  const out: Record<string, FileState> = {};
  for (const [store, file] of files) out[store] = await fileState(file);
  return out;
}

/**
 * The `-shm` file is the shared-memory index of a WAL. SQLite makes and rewrites it for any reader, and it holds no durable data.
 * It is recorded in the manifest as evidence, but it never counts as a change of the source.
 */
function withoutShm(states: Record<string, FileState> | undefined): string {
  return JSON.stringify(Object.fromEntries(Object.entries(states ?? {}).map(([store, state]) => {
    const { "-shm": _shm, ...sidecars } = state.sidecars;
    return [store, { ...state, sidecars }];
  })));
}

const sameFiles = (a: Record<string, FileState> | undefined, b: Record<string, FileState> | undefined) => withoutShm(a) === withoutShm(b);

interface Selection {
  mappings: StoreMapping[];
  tables: TransferTable[];
  storeOf: Map<string, string>;
}

function select(stores: readonly string[] | undefined, skip: readonly string[]): Selection {
  const known = new Set(transferMappings.map((m) => m.store));
  for (const name of [...skip, ...(stores ?? [])]) {
    if (!known.has(name)) throw new TransferError(`Unknown store ${name}`);
  }
  const mappings = transferMappings.filter((m) => (stores ? stores.includes(m.store) : !skip.includes(m.store)));
  if (mappings.length === 0) throw new TransferError("No store is selected");
  const storeOf = new Map<string, string>();
  for (const mapping of mappings) for (const table of mapping.tables) storeOf.set(table.name, mapping.store);
  return { mappings, tables: mappings.flatMap((m) => m.tables), storeOf };
}

interface Options {
  command: string;
  flags: Map<string, string[]>;
  bools: Set<string>;
}

const VALUE_FLAGS = new Set([
  "source-dir", "fence-file", "file", "skip-store", "manifest", "ledger", "out-dir", "manifest-out", "dir", "compare", "postgres-url-env",
]);
const BOOL_FLAGS = new Set(["dry-run", "expect-unchanged", "help"]);

function parse(argv: string[]): Options {
  const [command, ...rest] = argv;
  const flags = new Map<string, string[]>();
  const bools = new Set<string>();
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]!;
    const name = arg.startsWith("--") ? arg.slice(2) : undefined;
    if (name && BOOL_FLAGS.has(name)) bools.add(name);
    else if (name && VALUE_FLAGS.has(name)) {
      const value = rest[++i];
      if (value === undefined || value.startsWith("--")) throw new TransferError(`Missing value for --${name}`);
      flags.set(name, [...(flags.get(name) ?? []), value]);
    } else throw new TransferError("Unknown argument");
  }
  return { command: command ?? "", flags, bools };
}

const one = (o: Options, name: string): string | undefined => {
  const values = o.flags.get(name);
  if (values && values.length > 1) throw new TransferError(`Give --${name} once`);
  return values?.[0];
};
const need = (o: Options, name: string, env?: string): string => {
  const value = one(o, name) ?? (env ? process.env[env] : undefined);
  if (!value) throw new TransferError(`Missing --${name}`);
  return value;
};

function storeFiles(o: Options, dir: string, mappings: StoreMapping[]): Map<string, string> {
  const overrides = new Map<string, string>();
  for (const entry of o.flags.get("file") ?? []) {
    const at = entry.indexOf("=");
    if (at < 1) throw new TransferError("Use --file store=path");
    overrides.set(entry.slice(0, at), entry.slice(at + 1));
  }
  for (const store of overrides.keys()) if (!mappings.some((m) => m.store === store)) throw new TransferError(`Unknown store ${store}`);
  return new Map(mappings.map((m) => [m.store, path.resolve(overrides.get(m.store) ?? path.join(dir, m.file))]));
}

const csv = (o: Options, name: string): string[] => (o.flags.get(name) ?? []).flatMap((v) => v.split(",")).filter(Boolean);

function readManifest(file: string): Manifest {
  let manifest: Manifest;
  try {
    manifest = JSON.parse(readFileSync(file, "utf8")) as Manifest;
  } catch {
    throw new TransferError("The manifest cannot be read");
  }
  if (manifest?.kind !== "filedeck-hub-transfer-manifest" || manifest.format !== 1 || !Array.isArray(manifest.stores)) {
    throw new TransferError("The file is not a transfer manifest");
  }
  return manifest;
}

function writeManifest(file: string, manifest: Manifest, afterWrite?: (file: string) => void): "written" | "unchanged" {
  if (existsSync(file)) {
    const previous = readManifest(file);
    if (manifestId(previous) === manifestId(manifest)) return "unchanged";
    throw new TransferError("Refusing to replace a manifest with different content");
  }
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, JSON.stringify(manifest), { mode: 0o600, flag: "wx" });
  // Sync the file, then its folder, then read it back: the read-back then shows what is on disk. A bad file is removed, or it would block the next run.
  try {
    const fd = openSync(file, "r");
    try { fsyncSync(fd); } finally { closeSync(fd); }
    syncDirectory(path.dirname(file));
    afterWrite?.(file);
    if (manifestId(readManifest(file)) !== manifestId(manifest)) throw new TransferError("The manifest file differs from the export after it was written", EXIT_MISMATCH);
  } catch (error) {
    rmSync(file, { force: true });
    throw error;
  }
  return "written";
}

/**
 * The per-table check takes the fence lock with a 0 ms timeout, so a controller poll or a reader of a fenced hub that holds the lock at that moment
 * gives a false failure. Try again a few times with a short wait. The wait is bounded: 3 tries, at most 150 ms in total.
 */
export async function confirmDrained(drained: () => boolean, waits: readonly number[] = [50, 100]): Promise<boolean> {
  if (drained()) return true;
  for (const wait of waits) {
    await new Promise((resolve) => setTimeout(resolve, wait));
    if (drained()) return true;
  }
  return false;
}

/** Open each source read-only and immutable, behind the durable fence. Refuse on any live writer. */
function openFenced(fenceFile: string, files: Map<string, string>): { dbs: Map<string, DatabaseSync>; drained: () => boolean } {
  for (const file of files.values()) {
    if (!statSync(file, { throwIfNoEntry: false })?.isFile()) throw new TransferError("A source SQLite file is missing");
  }
  const { admission, drained } = sqliteWriteFence(path.resolve(fenceFile));
  if (!drained([...files.values()])) {
    throw new TransferError("The SQLite fence is not published, a writer is active, or a WAL or journal holds frames");
  }
  const dbs = new Map<string, DatabaseSync>();
  try {
    for (const [store, file] of files) dbs.set(store, admission.openReader(file));
  } catch (error) {
    for (const db of dbs.values()) db.close();
    if (error instanceof SqliteWriteUnavailable) throw new TransferError(error.message);
    throw error;
  }
  return { dbs, drained: () => drained([...files.values()]) };
}

function vaultContext(env: NodeJS.ProcessEnv): TransferContext {
  let secret = env.FILEDECK_VAULT_KEY;
  if (!secret && env.FILEDECK_VAULT_KEY_FILE) {
    try {
      secret = readFileSync(env.FILEDECK_VAULT_KEY_FILE, "utf8").trim();
    } catch {
      throw new TransferError("FILEDECK_VAULT_KEY_FILE cannot be read");
    }
  }
  return { vaultSecret: secret ? Buffer.from(secret) : undefined };
}

/* ------------------------------------------------------------ Postgres side */

function connect(o: Options, io: TransferIo, fallback: string): PostgresDatabase {
  const { env } = io;
  const key = one(o, "postgres-url-env") ?? fallback;
  if (io.postgres) return io.postgres(key);
  if (env[key] === undefined && env[`${key}_FILE`] === undefined) throw new TransferError(`Set ${key}`);
  try {
    return createPostgresDatabase(loadPostgresConnection(env, key));
  } catch {
    throw new TransferError(`${key} is not a valid connection setting`);
  }
}

async function checkSchema(session: PostgresSession): Promise<void> {
  let versions: number[];
  try {
    versions = await schemaVersions(session);
  } catch {
    throw new TransferError("The Postgres schema is missing. Run the migrator first");
  }
  if (versions.length !== migrations.length || versions.some((v, i) => v !== migrations[i]?.version)) {
    throw new TransferError("The Postgres schema version is incompatible");
  }
}

/** Read every table in one repeatable-read snapshot so the manifest is consistent. */
async function readPostgres<T>(db: PostgresDatabase, run: (session: PostgresSession) => Promise<T>): Promise<T> {
  return db.transaction(async (tx) => {
    await tx.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
    await checkSchema(tx);
    return run(tx);
  });
}

const placeholders = (rows: number, columns: number) =>
  Array.from({ length: rows }, (_, r) => `(${Array.from({ length: columns }, (_, c) => `$${r * columns + c + 1}`).join(", ")})`).join(", ");

/** Insert missing rows only. An existing row stays as it is: a difference is a verification failure, never an overwrite. */
async function insertBatch(session: PostgresSession, table: TransferTable, rows: Row[]): Promise<number> {
  const fixed = Object.entries(table.pgFixed ?? {});
  const names = [...fixed.map(([name]) => name), ...table.columns.map((c) => c.pg)];
  const params = rows.flatMap((row) => [...fixed.map(([, value]) => parameter(value)), ...row.map(parameter)]);
  const result = await session.query(
    `INSERT INTO ${HUB_SCHEMA}.${quote(table.pg)} (${names.map(quote).join(", ")}) VALUES ${placeholders(rows.length, names.length)} ON CONFLICT DO NOTHING`,
    params,
  );
  return result.rowCount ?? 0;
}

async function advanceSequences(session: PostgresSession, table: TransferTable): Promise<void> {
  for (const { sequence, column } of table.sequences ?? []) {
    const name = `${HUB_SCHEMA}.${quote(sequence)}`;
    const { rows } = await session.query<{ max: string | null }>(`SELECT max(${quote(column)})::text AS max FROM ${HUB_SCHEMA}.${quote(table.pg)}`);
    if (rows[0]?.max === null || rows[0]?.max === undefined) continue;
    // Never lower a sequence. A runtime writer may already have advanced it.
    await session.query(
      `SELECT setval($1::regclass, greatest($2::bigint, (SELECT CASE WHEN is_called THEN last_value ELSE 0 END FROM ${name})), true)`,
      [name, rows[0].max],
    );
  }
}

/* ------------------------------------------------------------------- ledger */

function readLedger(file: string, id: string): Set<string> {
  const done = new Set<string>();
  if (!existsSync(file)) return done;
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line) continue;
    let entry: { manifest?: string; table?: string };
    try {
      entry = JSON.parse(line) as typeof entry;
    } catch {
      continue; // a torn last line from an interrupted run
    }
    if (entry.manifest !== id) throw new TransferError("The ledger belongs to another manifest");
    if (entry.table) done.add(entry.table);
  }
  return done;
}

function appendLedger(file: string, entry: object): void {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const fd = openSync(file, "a", 0o600);
  try {
    writeFileSync(fd, `${JSON.stringify(entry)}\n`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/* ----------------------------------------------------------------- reporting */

const short = (hex: string) => hex.slice(0, 16);

function report(io: TransferIo, table: TransferTable, expected: TableDigest | undefined, actual: TableDigest | undefined, extra = ""): boolean {
  const diff = diffDigests(expected, actual);
  io.out(`table ${table.name} expected=${expected?.count ?? "none"} actual=${actual?.count ?? "none"} ` +
    `checksum=${actual ? short(actual.checksum) : "none"} missing=${diff.missing} extra=${diff.extra} changed=${diff.changed}${extra} ` +
    `${diff.match ? "ok" : "MISMATCH"}`);
  return diff.match;
}

function reportDecrypt(io: TransferIo, where: string, digests: Record<string, TableDigest>, tables: TransferTable[]): boolean {
  let checked = 0, failed = 0, any = false;
  for (const table of tables) {
    if (!table.check) continue;
    any = true;
    checked += digests[table.name]?.count ?? 0;
    failed += digests[table.name]?.failures ?? 0;
  }
  if (any) io.out(`decryption ${where} checked=${checked} failed=${failed} ${failed ? "FAILED" : "ok"}`);
  return failed === 0;
}

function compareAll(
  io: TransferIo, tables: TransferTable[], expected: Record<string, TableDigest>, actual: Record<string, TableDigest>,
): boolean {
  let ok = true;
  for (const table of tables) ok = report(io, table, expected[table.name], actual[table.name]) && ok;
  return ok;
}

/* ----------------------------------------------------------------- commands */

function manifestTables(manifest: Manifest, select_: Selection): void {
  for (const name of Object.keys(manifest.tables)) {
    if (!select_.storeOf.has(name)) throw new TransferError("The manifest names a table this tool does not map");
  }
  for (const table of select_.tables) {
    if (!manifest.tables[table.name]) throw new TransferError(`The manifest has no entry for ${table.name}`);
  }
}

function selectionFor(manifest: Manifest): Selection {
  return select(manifest.stores, []);
}

async function sourceManifest(o: Options, io: TransferIo, selection: Selection): Promise<{ manifest: Manifest; context: TransferContext; files: Map<string, string> }> {
  const dir = need(o, "source-dir");
  const files = storeFiles(o, dir, selection.mappings);
  const context = vaultContext(io.env);
  const fence = need(o, "fence-file", "FILEDECK_SQLITE_FENCE_FILE");
  const { dbs } = openFenced(fence, files);
  try {
    const before = await fileStates(files);
    const tables = await digestTables(selection.tables, new SqliteReader(dbs, selection.storeOf), context);
    return {
      manifest: { format: 1, kind: "filedeck-hub-transfer-manifest", origin: "sqlite", stores: selection.mappings.map((m) => m.store), files: before, tables },
      context, files,
    };
  } finally {
    for (const db of dbs.values()) db.close();
  }
}

async function commandManifest(o: Options, io: TransferIo): Promise<number> {
  const selection = select(undefined, csv(o, "skip-store"));
  const { manifest } = await sourceManifest(o, io, selection);
  io.out("fence ok: source is read through immutable connections");
  for (const table of selection.tables) io.out(`table ${table.name} rows=${manifest.tables[table.name]!.count} checksum=${short(manifest.tables[table.name]!.checksum)}`);
  const decrypted = reportDecrypt(io, "source", manifest.tables, selection.tables);
  io.out(`manifest ${writeManifest(need(o, "manifest"), manifest, io.hooks?.afterManifestWrite)}`);
  return decrypted ? EXIT_VERIFIED : EXIT_MISMATCH;
}

async function commandImport(o: Options, io: TransferIo): Promise<number> {
  const dry = o.bools.has("dry-run");
  const selection = select(undefined, csv(o, "skip-store"));
  const manifestFile = need(o, "manifest");
  const { manifest: source, context, files } = await sourceManifest(o, io, selection);
  io.out("fence ok: source is read through immutable connections");
  const decrypted = reportDecrypt(io, "source", source.tables, selection.tables);
  if (!decrypted) {
    io.out("import refused: source vault rows fail decryption");
    return EXIT_MISMATCH;
  }
  if (existsSync(manifestFile)) {
    // The manifest recorded at fence time is the contract: the source must still equal it.
    const recorded = readManifest(manifestFile);
    manifestTables(recorded, selection);
    if (!compareAll(io, selection.tables, recorded.tables, source.tables)) {
      io.out("import refused: the source differs from the manifest");
      return EXIT_MISMATCH;
    }
  }

  const urlEnv = "FILEDECK_POSTGRES_MIGRATOR_URL";
  const configured = io.postgres !== undefined || io.env[urlEnv] !== undefined || io.env[`${urlEnv}_FILE`] !== undefined || one(o, "postgres-url-env") !== undefined;
  if (dry && !configured) {
    io.out("dry run: no Postgres connection configured, no target comparison");
    for (const table of selection.tables) io.out(`table ${table.name} would import rows=${source.tables[table.name]!.count}`);
    return EXIT_VERIFIED;
  }
  const db = connect(o, io, urlEnv);
  try {
    // Compare the target first. A conflicting or unexpected row stops the import before any write.
    // A resume of the same manifest finds neither, because the earlier run inserted only matching rows.
    const target = await readPostgres(db, (tx) => digestTables(selection.tables, new PostgresReader(tx), context));
    let blocked = 0;
    for (const table of selection.tables) {
      const diff = diffDigests(source.tables[table.name], target[table.name]);
      blocked += diff.changed + diff.extra;
      io.out(`table ${table.name} would import rows=${diff.missing} existing=${source.tables[table.name]!.count - diff.missing - diff.changed} conflicts=${diff.changed} unexpected=${diff.extra}`);
    }
    if (dry) {
      io.out(blocked > 0 ? "dry run: the target holds conflicting or unexpected rows. Nothing was written" : "dry run: nothing was written");
      return blocked > 0 ? EXIT_MISMATCH : EXIT_VERIFIED;
    }
    if (blocked > 0) {
      io.out("import refused: the target holds conflicting or unexpected rows. Nothing was written");
      return EXIT_MISMATCH;
    }

    const id = manifestId(source);
    const ledger = one(o, "ledger") ?? `${manifestFile}.ledger`;
    const done = readLedger(ledger, id);
    writeManifest(manifestFile, source, io.hooks?.afterManifestWrite);

    const { dbs, drained } = openFenced(need(o, "fence-file", "FILEDECK_SQLITE_FENCE_FILE"), files);
    try {
      const reader = new SqliteReader(dbs, selection.storeOf);
      await checkSchemaTx(db);
      for (const table of selection.tables) {
        if (done.has(table.name)) {
          io.out(`table ${table.name} resumed: already imported per ledger`);
          continue;
        }
        let batches = 0, inserted = 0;
        for await (const rows of reader.rows(table)) {
          inserted += await db.transaction((tx) => insertBatch(tx, table, rows));
          io.hooks?.afterBatch?.(table.name, ++batches);
        }
        await db.transaction((tx) => advanceSequences(tx, table));
        // The ledger entry is the commit point of this table. A fence that opened after the start of the import must not be recorded as done.
        if (!(await confirmDrained(drained))) throw new TransferError("The SQLite fence or a source file changed during the import");
        appendLedger(ledger, { manifest: id, table: table.name, count: source.tables[table.name]!.count, checksum: source.tables[table.name]!.checksum });
        io.out(`table ${table.name} imported inserted=${inserted}`);
      }
      for (const handle of dbs.values()) handle.close();
      dbs.clear();
      // The fence must still hold, and the source files and sidecars must still be the bytes the manifest describes.
      if (!drained() || !sameFiles(await fileStates(files), source.files)) {
        throw new TransferError("The SQLite fence or a source file changed during the import");
      }
    } finally {
      for (const handle of dbs.values()) handle.close();
    }
    return await verifyPostgres(db, io, selection, source, context);
  } finally {
    await db.close().catch(() => undefined);
  }
}

async function checkSchemaTx(db: PostgresDatabase): Promise<void> {
  await db.transaction((tx) => checkSchema(tx));
}

async function verifyPostgres(db: PostgresDatabase, io: TransferIo, selection: Selection, expected: Manifest, context: TransferContext): Promise<number> {
  const actual = await readPostgres(db, (tx) => digestTables(selection.tables, new PostgresReader(tx), context));
  const same = compareAll(io, selection.tables, expected.tables, actual);
  const decrypted = reportDecrypt(io, "postgres", actual, selection.tables);
  io.out(same && decrypted ? "result: verified" : "result: MISMATCH");
  return same && decrypted ? EXIT_VERIFIED : EXIT_MISMATCH;
}

async function commandVerify(o: Options, io: TransferIo): Promise<number> {
  const manifest = readManifest(need(o, "manifest"));
  const selection = selectionFor(manifest);
  manifestTables(manifest, selection);
  const context = vaultContext(io.env);
  const db = connect(o, io, "FILEDECK_POSTGRES_URL");
  try {
    return await verifyPostgres(db, io, selection, manifest, context);
  } finally {
    await db.close().catch(() => undefined);
  }
}

async function commandVerifyFiles(o: Options, io: TransferIo): Promise<number> {
  const manifest = readManifest(need(o, "manifest"));
  const selection = selectionFor(manifest);
  manifestTables(manifest, selection);
  const context = vaultContext(io.env);
  const files = storeFiles(o, need(o, "dir"), selection.mappings);
  const dbs = new Map<string, DatabaseSync>();
  try {
    for (const [store, file] of files) {
      if (!statSync(file, { throwIfNoEntry: false })?.isFile()) throw new TransferError("An exported SQLite file is missing");
      dbs.set(store, openImmutable(file));
    }
    const actual = await digestTables(selection.tables, new SqliteReader(dbs, selection.storeOf), context);
    const same = compareAll(io, selection.tables, manifest.tables, actual);
    const decrypted = reportDecrypt(io, "files", actual, selection.tables);
    for (const [store, db] of dbs) {
      const check = (db.prepare("PRAGMA integrity_check").get() as { integrity_check?: string } | undefined)?.integrity_check;
      io.out(`integrity ${store} ${check === "ok" ? "ok" : "FAILED"}`);
      if (check !== "ok") return EXIT_MISMATCH;
    }
    io.out(same && decrypted ? "result: verified" : "result: MISMATCH");
    return same && decrypted ? EXIT_VERIFIED : EXIT_MISMATCH;
  } finally {
    for (const db of dbs.values()) db.close();
  }
}

function writeSqliteFiles(dir: string, selection: Selection): { tee: (table: TransferTable, rows: Row[]) => void; finish: () => Map<string, string>; abort: () => void } {
  // A directory this tool creates is private. An existing directory keeps its mode.
  if (mkdirSync(dir, { recursive: true, mode: 0o700 }) !== undefined) chmodSync(dir, 0o700);
  const partials = new Map<string, { file: string; final: string; db: DatabaseSync }>();
  const targets = new Map<string, string>();
  for (const mapping of selection.mappings) {
    const final = path.join(dir, mapping.file);
    const file = `${final}.partial`;
    for (const suffix of ["", "-journal", "-wal", "-shm"]) rmSync(`${file}${suffix}`, { force: true });
    // Create the file private before SQLite writes any secret into it. SQLite gives its journal the same mode.
    closeSync(openSync(file, "wx", 0o600));
    const db = new DatabaseSync(file);
    db.exec("PRAGMA journal_mode = DELETE");
    db.exec(mapping.ddl);
    db.exec("BEGIN");
    partials.set(mapping.store, { file, final, db });
    targets.set(mapping.store, final);
  }
  const statements = new Map<string, ReturnType<DatabaseSync["prepare"]>>();
  const bindValue = (value: Value) => typeof value === "boolean" ? (value ? 1n : 0n) : value;
  return {
    tee(table, rows) {
      const store = selection.storeOf.get(table.name)!;
      let statement = statements.get(table.name);
      if (!statement) {
        const names = table.columns.map((c) => sqliteQuote(c.sqlite ?? c.pg));
        statement = partials.get(store)!.db.prepare(`INSERT INTO ${sqliteQuote(table.sqlite)} (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`);
        statements.set(table.name, statement);
      }
      for (const row of rows) statement.run(...row.map(bindValue) as never[]);
    },
    finish() {
      for (const { db, file } of partials.values()) {
        db.exec("COMMIT");
        db.close();
        chmodSync(file, 0o600);
        const fd = openSync(file, "r");
        try { fsyncSync(fd); } finally { closeSync(fd); }
      }
      return targets;
    },
    abort() {
      for (const { db, file } of partials.values()) {
        try { db.close(); } catch { /* already closed */ }
        for (const suffix of ["", "-journal"]) rmSync(`${file}${suffix}`, { force: true });
      }
    },
  };
}

/** Errors of `link` that mean the file system has no hard links, not that the target exists. */
const NO_HARD_LINKS = new Set(["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EXDEV", "EMLINK", "EACCES"]);

function syncDirectory(dir: string): void {
  let fd: number | undefined;
  try {
    fd = openSync(dir, "r");
    fsyncSync(fd);
  } catch {
    // Some file systems cannot sync a directory. The file itself is already synced.
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** The temporary copy of a store file: `<final>.copy-<pid>-<random>`. Only this form is ever removed as a stale copy. */
const copyName = (final: string) => `${final}.copy-${process.pid}-${randomBytes(8).toString("hex")}`;

/** Remove the copies that an earlier run of this command left, when the process that made one has ended. A final file is never touched. */
function removeStaleCopies(final: string): void {
  const dir = path.dirname(final);
  const prefix = `${path.basename(final)}.copy-`;
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    const match = name.startsWith(prefix) ? /^(\d+)-[0-9a-f]{16}$/.exec(name.slice(prefix.length)) : null;
    if (!match) continue;
    const pid = Number(match[1]);
    if (pid === process.pid) continue;
    try {
      process.kill(pid, 0);
      continue; // the process lives: this is its copy in progress
    } catch (error) {
      if ((error as { code?: string }).code !== "ESRCH") continue; // EPERM: a live process of another user
    }
    rmSync(path.join(dir, name), { force: true });
  }
}

/**
 * Put a finished file in place without ever replacing a file. A hard link fails with EEXIST when the target exists.
 * Without hard links, copy to a unique temporary name made with an exclusive create, sync it, and rename it to the final name.
 * The final name is never made before the copy is complete, so a crash cannot leave an empty final file. A crash leaves only
 * the temporary copy, and the next run removes it. A final file that exists is refused, never replaced. Rename cannot refuse to replace,
 * so a file that appears in the short time between the check and the rename is the one case this cannot stop.
 */
export function placeFile(partial: string, final: string, store: string, link: (from: string, to: string) => void = linkSync): "linked" | "copied" {
  const refuse = () => new TransferError(`Refusing to replace the different file for store ${store}`);
  try {
    link(partial, final);
    syncDirectory(path.dirname(final));
    return "linked";
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (code === "EEXIST") throw refuse();
    if (!code || !NO_HARD_LINKS.has(code)) throw error;
  }
  removeStaleCopies(final);
  const copy = copyName(final);
  try {
    copyFileSync(partial, copy, constants.COPYFILE_EXCL);
    chmodSync(copy, 0o600);
    const fd = openSync(copy, "r");
    try { fsyncSync(fd); } finally { closeSync(fd); }
    if (lstatSync(final, { throwIfNoEntry: false })) throw refuse();
    renameSync(copy, final);
    syncDirectory(path.dirname(final));
    return "copied";
  } finally {
    rmSync(copy, { force: true });
  }
}

async function commandExport(o: Options, io: TransferIo): Promise<number> {
  const selection = select(undefined, csv(o, "skip-store"));
  const outDir = path.resolve(need(o, "out-dir"));
  const fence = one(o, "fence-file") ?? io.env.FILEDECK_SQLITE_FENCE_FILE;
  const sourceDir = one(o, "source-dir");
  for (const protectedDir of [fence ? path.dirname(path.resolve(fence)) : undefined, sourceDir ? path.resolve(sourceDir) : undefined]) {
    if (protectedDir && existsSync(outDir) && realpathSync(outDir) === (existsSync(protectedDir) ? realpathSync(protectedDir) : protectedDir)) {
      throw new TransferError("The output directory must not be the SQLite source directory");
    }
  }
  const context = vaultContext(io.env);
  const manifestOut = need(o, "manifest-out");
  const compare = one(o, "compare") ? readManifest(one(o, "compare")!) : undefined;
  if (compare) manifestTables(compare, selection);

  const db = connect(o, io, "FILEDECK_POSTGRES_URL");
  const writer = writeSqliteFiles(outDir, selection);
  let digests: Record<string, TableDigest>;
  try {
    digests = await readPostgres(db, (tx) => digestTables(selection.tables, new PostgresReader(tx), context, writer.tee));
  } catch (error) {
    writer.abort();
    throw error;
  } finally {
    await db.close().catch(() => undefined);
  }
  const manifest: Manifest = { format: 1, kind: "filedeck-hub-transfer-manifest", origin: "postgres", stores: selection.mappings.map((m) => m.store), tables: digests };
  const decrypted = reportDecrypt(io, "postgres", digests, selection.tables);
  const targets = writer.finish();

  // Read the finished files back and compare them with what Postgres returned.
  const dbs = new Map<string, DatabaseSync>();
  let exported: Record<string, TableDigest>;
  try {
    for (const [store, final] of targets) dbs.set(store, openImmutable(`${final}.partial`));
    exported = await digestTables(selection.tables, new SqliteReader(dbs, selection.storeOf), context);
  } finally {
    for (const handle of dbs.values()) handle.close();
  }
  const same = compareAll(io, selection.tables, digests, exported);
  if (!same || !decrypted) {
    for (const final of targets.values()) rmSync(`${final}.partial`, { force: true });
    io.out("result: MISMATCH");
    return EXIT_MISMATCH;
  }
  // Never replace an existing file. An identical one is a repeat run.
  // Check every target first, so a refusal leaves no store of this run in place.
  const existing = new Set<string>();
  try {
    for (const [store, final] of targets) {
      if (!existsSync(final)) continue;
      const storeTables = selection.tables.filter((t) => selection.storeOf.get(t.name) === store);
      const open = new Map([[store, openImmutable(final)]]);
      try {
        const current = await digestTables(storeTables, new SqliteReader(open, selection.storeOf), context);
        if (!storeTables.every((t) => diffDigests(digests[t.name], current[t.name]).match)) {
          throw new TransferError(`Refusing to replace the different file for store ${store}`);
        }
      } finally {
        open.get(store)!.close();
      }
      existing.add(store);
    }
    const linked: string[] = [];
    try {
      for (const [store, final] of targets) {
        if (existing.has(store)) {
          io.out(`file ${store} unchanged`);
          continue;
        }
        placeFile(`${final}.partial`, final, store, io.hooks?.link);
        linked.push(final);
        io.out(`file ${store} written`);
      }
      // Read each file again where it now lies. Only that file is the result of the export.
      for (const [store, final] of targets) {
        if (!linked.includes(final)) continue;
        const storeTables = selection.tables.filter((t) => selection.storeOf.get(t.name) === store);
        const open = new Map([[store, openImmutable(final)]]);
        try {
          const placed = await digestTables(storeTables, new SqliteReader(open, selection.storeOf), context);
          if (!storeTables.every((t) => diffDigests(digests[t.name], placed[t.name]).match)) {
            throw new TransferError(`The exported file for store ${store} differs from the Postgres rows after it was placed`, EXIT_MISMATCH);
          }
        } finally {
          open.get(store)!.close();
        }
      }
    } catch (error) {
      for (const final of linked) rmSync(final, { force: true });
      throw error;
    }
  } finally {
    for (const final of targets.values()) rmSync(`${final}.partial`, { force: true });
  }
  const manifestResult = writeManifest(path.resolve(manifestOut), manifest, io.hooks?.afterManifestWrite);
  io.out(`manifest ${manifestResult}`);
  if (compare) {
    const same2 = compareAll(io, selection.tables, compare.tables, digests);
    io.out(`forward comparison: ${same2 ? "identical" : "differs (expected if Postgres accepted writes)"}`);
    if (!same2 && o.bools.has("expect-unchanged")) return EXIT_MISMATCH;
  }
  io.out("result: verified");
  return EXIT_VERIFIED;
}

export const USAGE = `Usage: hub-store-transfer <command> [options]
  manifest     --source-dir D --fence-file F --manifest M [--skip-store a,b]
  import       --source-dir D --fence-file F --manifest M [--ledger L] [--dry-run] [--skip-store a,b]
  verify       --manifest M
  export       --out-dir D --manifest-out M [--compare FORWARD_MANIFEST [--expect-unchanged]]
  verify-files --dir D --manifest M
Common: --file store=path (override a store file), FILEDECK_VAULT_KEY[_FILE] (vault decryption check).
Postgres: import uses FILEDECK_POSTGRES_MIGRATOR_URL, the others FILEDECK_POSTGRES_URL (override with --postgres-url-env).
Exit codes: 0 verified, 1 mismatch (import --dry-run: a conflicting or unexpected target row), 2 usage, fence or connection error.`;

/** Sanitise an error. Print fixed text and an error code only, never a driver message. */
export function safeError(error: unknown): string {
  if (error instanceof TransferError) return error.message;
  const message = error instanceof Error ? error.message : "";
  if (message === "FileDeck Postgres operation failed" || message.startsWith("FileDeck Postgres revocation")) {
    const code = (error as { code?: string }).code;
    return `Postgres operation failed${code ? ` (SQLSTATE ${code})` : ""}`;
  }
  const name = error instanceof Error ? error.constructor.name : "Error";
  const code = (error as { code?: unknown } | null)?.code;
  return `Unexpected ${/^\w{1,40}$/.test(name) ? name : "Error"}${typeof code === "string" && /^[A-Z0-9_]{1,40}$/.test(code) ? ` (${code})` : ""}`;
}

export async function runTransfer(argv: string[], io: TransferIo): Promise<number> {
  try {
    if (argv[0] === "--help" || argv[0] === "help") {
      io.out(USAGE);
      return EXIT_VERIFIED;
    }
    const o = parse(argv);
    if (o.bools.has("help")) {
      io.out(USAGE);
      return EXIT_VERIFIED;
    }
    switch (o.command) {
      case "manifest": return await commandManifest(o, io);
      case "import": return await commandImport(o, io);
      case "verify": return await commandVerify(o, io);
      case "export": return await commandExport(o, io);
      case "verify-files": return await commandVerifyFiles(o, io);
      default: throw new TransferError("Unknown command. Run with --help");
    }
  } catch (error) {
    io.out(`error: ${safeError(error)}`);
    return error instanceof TransferError ? error.exit : EXIT_USAGE;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await runTransfer(process.argv.slice(2), { env: process.env, out: (line) => console.log(line) });
}
