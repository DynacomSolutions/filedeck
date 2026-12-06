import { loadPostgresConnection } from "../config.ts";
import { migrateHubStore } from "./migrate.ts";
import { createPostgresDatabase } from "./postgres.ts";

try {
  const runtimeRole = process.env.FILEDECK_POSTGRES_RUNTIME_ROLE;
  if (!runtimeRole || runtimeRole.includes("\0")) throw new Error("Set FILEDECK_POSTGRES_RUNTIME_ROLE to the runtime login name");
  const connection = loadPostgresConnection(process.env, "FILEDECK_POSTGRES_MIGRATOR_URL");
  const database = createPostgresDatabase(connection);
  try {
    await migrateHubStore(database, runtimeRole);
    console.log("FileDeck Postgres schema is current");
  } finally {
    await database.close();
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : "FileDeck Postgres migration failed");
  process.exitCode = 1;
}
