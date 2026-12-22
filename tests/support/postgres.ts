import { PostgreSqlContainer } from "@testcontainers/postgresql";
import type pg from "pg";
import { createPool } from "../../src/adapters/postgres/postgres-store.js";

/**
 * A PostgreSQL 18 with the service's database as the cluster has it: owned by a plain login role, which row-level
 * security binds. `admin` is the superuser it does not bind, to prepare rows and to see what is really there.
 */
export async function startPostgres() {
  const container = await new PostgreSqlContainer("postgres:18").withDatabase("tenants").start();
  const admin = createPool(container.getConnectionUri(), 8);
  await admin.query("CREATE ROLE tenants LOGIN PASSWORD 'local'");
  await admin.query("ALTER DATABASE tenants OWNER TO tenants");
  const url = new URL(container.getConnectionUri());
  url.username = "tenants";
  url.password = "local";
  const service: pg.Pool = createPool(url.toString(), 8);
  return {
    admin,
    service,
    superuserUrl: container.getConnectionUri(),
    async stop(): Promise<void> {
      await service.end();
      await admin.end();
      await container.stop();
    },
  };
}
