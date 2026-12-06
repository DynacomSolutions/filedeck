import type { HubStoreConfig, PostgresConnection } from "./settings.ts";

export type Awaitable<T> = T | Promise<T>;

/** Use a synchronous SQLite implementation or an asynchronous Postgres implementation. */
export type StoreMethods<T> = {
  [K in keyof T]: T[K] extends (...args: infer Args) => infer Result
    ? (...args: Args) => Awaitable<Result> : T[K];
};

export function createHubStore<T>(config: HubStoreConfig | undefined, factories: {
  sqlite: () => T;
  postgres: (connection: PostgresConnection) => T;
}): T {
  return config?.kind === "postgres" ? factories.postgres(config.connection) : factories.sqlite();
}
