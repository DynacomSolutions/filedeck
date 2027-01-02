import { closeSync, constants, fstatSync, openSync, readFileSync, readlinkSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { inspect } from "node:util";
import { checkServerIdentity, createSecureContext } from "node:tls";
import type { PoolConfig } from "pg";

export type HubStoreConfig = { kind: "sqlite" } | { kind: "postgres"; connection: PostgresConnection };

export function readPostgresFile(file: string, credential: boolean): Buffer {
  // Kubernetes projects a leaf symlink through ..data to a versioned directory.
  // Hold the opened descriptor across validation and the read.
  let projectedFile: string | undefined;
  if (credential) {
    try {
      const data = readlinkSync(join(dirname(file), "..data"));
      if (readlinkSync(file) === `..data/${basename(file)}` && /^\.\.[^./][^/]*$/.test(data)) {
        projectedFile = join(dirname(file), data, basename(file));
      }
    } catch { /* A regular credential file needs no projection. */ }
  }
  const fd = openSync(projectedFile ?? file, constants.O_RDONLY | constants.O_NONBLOCK | (credential ? constants.O_NOFOLLOW : 0));
  try {
    const stat = fstatSync(fd);
    const mode = stat.mode & 0o7777;
    const permitted = credential ? (mode & 0o7077) === 0 || (projectedFile !== undefined && mode === 0o440) : (mode & 0o022) === 0;
    if (!stat.isFile() || (stat.uid !== 0 && stat.uid !== process.getuid?.()) || !permitted) {
      throw new Error("Invalid Postgres file ownership, type or permissions");
    }
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

// Keep credentials out of configuration dumps. Pass explicit fields to pg so URL or PGSSLMODE
// settings cannot replace the TLS options.
export class PostgresConnection {
  #options: PoolConfig;

  constructor(url: string | undefined, caFile: string | undefined, key: string) {
    let host: string, port: number, user: string, password: string, database: string;
    try {
      const parsed = new URL(url ?? "");
      const params = [...parsed.searchParams];
      const sslmodeParams = params.filter(([k]) => k === "sslmode");
      const sslrootcertParams = params.filter(([k]) => k === "sslrootcert");
      const hasOnlyAllowedParams = params.every(([k]) => k === "sslmode" || k === "sslrootcert");
      if (!["postgresql:", "postgres:"].includes(parsed.protocol) || parsed.hash ||
        !hasOnlyAllowedParams ||
        sslmodeParams.length !== 1 || sslmodeParams[0]![1] !== "verify-full" ||
        sslrootcertParams.length > 1 ||
        (sslrootcertParams.length === 1 && !sslrootcertParams[0]![1])) {
        throw new Error();
      }
      host = parsed.hostname.replace(/^\[|\]$/g, "");
      port = Number(parsed.port || "5432");
      user = decodeURIComponent(parsed.username);
      password = decodeURIComponent(parsed.password);
      database = decodeURIComponent(parsed.pathname.slice(1));
      if (!host || !user || !password || !database || port < 1 ||
        /[\s%/\\,]/.test(host) || database.includes("/") ||
        [user, password, database].some((value) => value.includes("\0"))) throw new Error();
    } catch {
      throw new Error(`${key} requires a host, login, password, database and sslmode=verify-full (optional sslrootcert is ignored in favour of FILEDECK_POSTGRES_CA_FILE)`);
    }
    let ca: Buffer;
    try {
      if (!caFile) throw new Error();
      ca = readPostgresFile(caFile, false);
      if (!ca.includes("-----BEGIN CERTIFICATE-----")) throw new Error();
      createSecureContext({ ca });
    } catch {
      throw new Error("FILEDECK_POSTGRES_CA_FILE must contain a readable PEM CA certificate");
    }
    this.#options = {
      host, port, user, database,
      password: () => password,
      ssl: {
        ca,
        rejectUnauthorized: true,
        checkServerIdentity: (_hostname, cert) => checkServerIdentity(host, cert),
      },
      options: "-c search_path=pg_catalog",
      connectionTimeoutMillis: 5000,
      // A half-open connection (a failed node, a dropped route) must show as an error within seconds, not after the kernel gives up.
      keepAlive: true,
      keepAliveInitialDelayMillis: 5000,
    };
  }

  poolOptions(): PoolConfig {
    return { ...this.#options };
  }

  [inspect.custom](): string { return "PostgresConnection [redacted]"; }
}
