import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import type pg from "pg";
import type { Logger } from "../../usecases/ports.js";

// Every starting instance takes this advisory lock, so they migrate one after the other. Advisory lock keys share one
// space per database; this service numbers its keys from 726001.
const MIGRATION_LOCK_KEY = 726_001;
const MIGRATION_FILE = /^(\d{3,})_[a-z0-9_]+\.sql$/;

/** migrations/ beside src/ (and beside dist/ in the image). */
export const MIGRATIONS_DIR = new URL("../../../migrations/", import.meta.url);

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

async function inTransaction(client: pg.PoolClient, work: () => Promise<unknown>): Promise<void> {
  await client.query("BEGIN");
  try {
    await work();
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}

/**
 * Applies the files NNN_name.sql not applied yet, in order, each in a transaction of its own, and records each in
 * shared.schema_migrations with its checksum. A file changed after it was applied stops the start: an applied
 * migration is never edited, a new file follows instead. Returns the files it applied.
 */
export async function runMigrations(pool: pg.Pool, logger: Logger, directory: URL = MIGRATIONS_DIR): Promise<string[]> {
  const files = (await readdir(directory)).filter((name) => MIGRATION_FILE.test(name)).sort();
  const client = await pool.connect();
  const applied: string[] = [];
  try {
    // The pool's statement timeout is for requests: a migration, or the wait for another instance's, may take longer.
    await client.query("SET statement_timeout = 0");
    await client.query("SELECT pg_advisory_lock($1)", [MIGRATION_LOCK_KEY]);
    await client.query("CREATE SCHEMA IF NOT EXISTS shared");
    await client.query(
      "CREATE TABLE IF NOT EXISTS shared.schema_migrations (version text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())",
    );
    const { rows } = await client.query<{ version: string; checksum: string }>("SELECT version, checksum FROM shared.schema_migrations");
    const recorded = new Map(rows.map(({ version, checksum }) => [version, checksum]));

    for (const file of files) {
      const sql = await readFile(new URL(file, directory), "utf8");
      const checksum = sha256(sql);
      const before = recorded.get(file);
      if (before === checksum) continue;
      if (before !== undefined) throw new Error(`Migration ${file} was changed after it was applied`);
      await inTransaction(client, async () => {
        await client.query(sql);
        await client.query("INSERT INTO shared.schema_migrations (version, checksum) VALUES ($1, $2)", [file, checksum]);
      });
      applied.push(file);
      logger.info({ migration: file }, "Applied a migration");
    }
  } finally {
    // Released even when the unlock fails, so the pool gets the connection back, with its own timeout.
    await client
      .query("SELECT pg_advisory_unlock($1)", [MIGRATION_LOCK_KEY])
      .then(() => client.query("RESET statement_timeout"))
      .finally(() => client.release());
  }
  return applied;
}
