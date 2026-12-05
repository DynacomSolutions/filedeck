import { readFileSync } from "node:fs";
import { inspect } from "node:util";
import { checkServerIdentity, createSecureContext } from "node:tls";
import type { PoolConfig } from "pg";

export type HubStoreConfig = { kind: "sqlite" } | { kind: "postgres"; connection: PostgresConnection };

// Keep credentials out of configuration dumps. Pass explicit fields to pg so URL or PGSSLMODE
// settings cannot replace the TLS options.
export class PostgresConnection {
  #options: PoolConfig;

  constructor(url: string | undefined, caFile: string | undefined, key: string) {
    let host: string, port: number, user: string, password: string, database: string;
    try {
      const parsed = new URL(url ?? "");
      if (!["postgresql:", "postgres:"].includes(parsed.protocol) || parsed.hash ||
        [...parsed.searchParams].length !== 1 || parsed.searchParams.get("sslmode") !== "verify-full") {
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
      throw new Error(`${key} requires a host, login, password, database and sslmode=verify-full as its only parameter`);
    }
    let ca: Buffer;
    try {
      if (!caFile) throw new Error();
      ca = readFileSync(caFile);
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
      connectionTimeoutMillis: 5000,
    };
  }

  poolOptions(): PoolConfig {
    return { ...this.#options };
  }

  [inspect.custom](): string { return "PostgresConnection [redacted]"; }
}
