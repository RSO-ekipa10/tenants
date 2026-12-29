import { randomUUID } from "node:crypto";
import { copyFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { IdentitySyncWorker } from "../../src/adapters/identity-sync/worker.js";
import { FakeIdentityProvider } from "../../src/adapters/memory/fake-identity-provider.js";
import { MemoryEventPublisher } from "../../src/adapters/memory/memory-publisher.js";
import { createMetrics } from "../../src/adapters/metrics/metrics.js";
import { OutboxRelay } from "../../src/adapters/outbox/relay.js";
import { MIGRATIONS_DIR, abovePolicies, runMigrations } from "../../src/adapters/postgres/migrate.js";
import { PostgresStore, createPool } from "../../src/adapters/postgres/postgres-store.js";
import { hashInviteCode, newInvite } from "../../src/domain/invite.js";
import { newTenant } from "../../src/domain/tenant.js";
import { AcceptInvite } from "../../src/usecases/accept-invite.js";
import { ChangeMemberRole } from "../../src/usecases/change-member-role.js";
import { CreateInvite } from "../../src/usecases/create-invite.js";
import { CreateTenant } from "../../src/usecases/create-tenant.js";
import { ReactivateTenant, SuspendTenant } from "../../src/usecases/tenant-status.js";
import { GetMe } from "../../src/usecases/get-me.js";
import { ListMembers } from "../../src/usecases/list-members.js";
import { ListMyOrganizations } from "../../src/usecases/list-my-organizations.js";
import { ListTenants } from "../../src/usecases/list-tenants.js";
import type { OutboxMessage, UseCaseDeps } from "../../src/usecases/ports.js";
import { ReconcileIdentity } from "../../src/usecases/reconcile-identity.js";
import { ShareJoin } from "../../src/usecases/share-join.js";
import { FakeMarkets, shareToken } from "../support/fake-markets.js";
import { RecordingLogger, SequentialIds, TEST_INVITES, TEST_LIMITS, TEST_ROLE_CHANGES, TestClock, TestFlags, caller } from "../support/harness.js";
import { parseSamples } from "../support/metrics.js";
import { startPostgres } from "../support/postgres.js";

// Needs a Docker daemon: "npm run test:integration", not part of "npm test".

let database: Awaited<ReturnType<typeof startPostgres>>;
/** The superuser's: it sees every row, whatever the policies say. */
let pool: pg.Pool;
let store: PostgresStore;
const logger = new RecordingLogger();

beforeAll(async () => {
  database = await startPostgres();
  pool = database.admin;
  await runMigrations(database.service, logger);
  store = new PostgresStore(database.service);
});

afterAll(async () => {
  await database?.stop();
});

beforeEach(async () => {
  // RESTART IDENTITY: the identity-sync versions start at 1 in every test.
  await pool.query("TRUNCATE shared.outbox, shared.invite_codes, shared.memberships, shared.tenants, shared.identity_sync RESTART IDENTITY");
  await pool.query("UPDATE shared.identity_checks SET queued_at = '-infinity'");
});

const NOW = new Date("2026-11-01T10:00:00.000Z");
const T1 = "00000000-0000-7000-8000-000000000001";
const T2 = "00000000-0000-7000-8000-000000000002";

const insertTenant = (id: string, slug: string) => store.transaction((r) => r.tenants.insert(newTenant({ id, name: slug, slug, createdBy: "admin", now: NOW })));
const count = async (sql: string) => (await pool.query(sql)).rowCount;

/** Use-case dependencies over the real store, with a fresh clock and ids per test. */
const depsOver = (target: PostgresStore): UseCaseDeps => ({ store: target, clock: new TestClock(), ids: new SequentialIds(), logger });

/** A tenant founded by "founder" (slug "acme" unless given) and a single-use tenant-admin invite to it. */
async function acmeInvite(deps: UseCaseDeps, slug = "acme") {
  const { tenant } = await new CreateTenant(deps, TEST_LIMITS).execute({ name: slug, slug, emailVerified: true, caller: caller("founder") });
  const invite = await new CreateInvite(deps, TEST_INVITES).execute({ tenantId: tenant.id, role: "tenant-admin", maxUses: 1, expiresInHours: 1, caller: caller("founder") });
  return { ...invite, tenantId: tenant.id };
}

/** Acme with these tenant admins, the first one its founder; each joins a millisecond after the one before. */
async function acmeWithAdmins(deps: UseCaseDeps, ...admins: string[]) {
  const [founder = "founder", ...others] = admins;
  const { tenant } = await new CreateTenant(deps, TEST_LIMITS).execute({ name: "Acme", slug: "acme", emailVerified: true, caller: caller(founder) });
  const accept = new AcceptInvite(deps);
  const invite = await new CreateInvite(deps, TEST_INVITES).execute({ tenantId: tenant.id, role: "tenant-admin", maxUses: 10, expiresInHours: 1, caller: caller(founder) });
  for (const admin of others) {
    (deps.clock as TestClock).tick();
    await accept.execute({ code: invite.code, caller: caller(admin) });
  }
  return { tenant, change: new ChangeMemberRole(deps, TEST_ROLE_CHANGES) };
}

const MIGRATIONS = [
  "001_init.sql",
  "002_identity_sync.sql",
  "003_several_memberships.sql",
  "004_tenant_creation_limits.sql",
  "005_tenant_suspension.sql",
  "006_row_level_security.sql",
  "007_outbox_traceparent.sql",
  "008_identity_sync_fencing.sql",
  "009_invite_ids.sql",
  "010_outbox_subject.sql",
  "011_identity_checks.sql",
  "012_outbox_published_index.sql",
];

describe("migrations", () => {
  it("record what they applied and apply nothing a second time", async () => {
    const { rows } = await pool.query<{ version: string; checksum: string }>("SELECT version, checksum FROM shared.schema_migrations ORDER BY version");
    expect(rows).toEqual(MIGRATIONS.map((version) => ({ version, checksum: expect.stringMatching(/^[0-9a-f]{64}$/) })));
    await expect(runMigrations(pool, logger)).resolves.toEqual([]);
  });

  it("apply a new file once when two instances start together, and refuse it once it was changed", async () => {
    const directory = await mkdtemp(join(tmpdir(), "tenants-migrations-"));
    try {
      const url = pathToFileURL(`${directory}/`);
      await writeFile(join(directory, "900_probe.sql"), "CREATE TABLE shared.probe (id integer);\n");
      const runs = await Promise.all([runMigrations(pool, logger, url), runMigrations(pool, logger, url)]);
      expect(runs.map((applied) => applied.length).sort()).toEqual([0, 1]);

      await writeFile(join(directory, "900_probe.sql"), "CREATE TABLE shared.probe (id bigint);\n");
      await expect(runMigrations(pool, logger, url)).rejects.toThrow("Migration 900_probe.sql was changed after it was applied");
    } finally {
      await pool.query("DROP TABLE IF EXISTS shared.probe");
      await pool.query("DELETE FROM shared.schema_migrations WHERE version = '900_probe.sql'");
      await rm(directory, { recursive: true, force: true });
    }
  });

  /** A database of its own; `migrateWith` adds files to those a version has and starts it. */
  async function upgrading(work: (probe: pg.Pool, migrateWith: (files: string[]) => Promise<string[]>) => Promise<void>) {
    await pool.query("DROP DATABASE IF EXISTS upgrade_probe WITH (FORCE)");
    await pool.query("CREATE DATABASE upgrade_probe");
    const url = new URL(database.superuserUrl);
    url.pathname = "/upgrade_probe";
    const probe = createPool(url.toString(), 3);
    const directory = await mkdtemp(join(tmpdir(), "tenants-upgrade-"));
    try {
      await work(probe, async (files) => {
        for (const file of files) await copyFile(new URL(file, MIGRATIONS_DIR), join(directory, file));
        return runMigrations(probe, logger, pathToFileURL(`${directory}/`));
      });
    } finally {
      await probe.end();
      // Not by force: a connection may still be closing after end(), and nobody listens for its error any more.
      // PostgreSQL waits up to 5 s for it.
      await pool.query("DROP DATABASE upgrade_probe");
      await rm(directory, { recursive: true, force: true });
    }
  }

  it("let 003 open an existing database to several tenants per user, and keep one membership per pair", () =>
    upgrading(async (probe, migrateWith) => {
      await migrateWith(["001_init.sql", "002_identity_sync.sql"]);
      for (const [id, slug] of [
        [T1, "tenant-one"],
        [T2, "tenant-two"],
      ]) {
        await probe.query("INSERT INTO shared.tenants (id, name, slug, status, created_by, created_at) VALUES ($1, $2, $2, 'active', 'a', now())", [id, slug]);
      }
      const memberOf = (tenantId: string) =>
        probe.query("INSERT INTO shared.memberships (tenant_id, user_id, role, joined_at, updated_at) VALUES ($1, 'user-1', 'trader', now(), now())", [tenantId]);
      await memberOf(T1);
      await expect(memberOf(T2)).rejects.toMatchObject({ code: "23505", constraint: "memberships_user_id_key" });

      await expect(migrateWith(["003_several_memberships.sql"])).resolves.toEqual(["003_several_memberships.sql"]);

      await memberOf(T2);
      await expect(memberOf(T1)).rejects.toMatchObject({ code: "23505", constraint: "memberships_pkey" });
    }));

  it("let the version before 007 go on writing events and starting, and publish what it wrote without a trace", () =>
    upgrading(async (probe, migrateWith) => {
      const before = MIGRATIONS.slice(0, MIGRATIONS.indexOf("007_outbox_traceparent.sql"));
      await migrateWith(before);
      // The statement of that version.
      const write = (n: number) =>
        probe.query("INSERT INTO shared.outbox (id, aggregate_id, subject, type, payload, created_at) VALUES ($1, 'a', 'chance.tenants.Probe', 'probe', $2::jsonb, now())", [
          `00000000-0000-7000-8000-00000000000${n}`,
          JSON.stringify({ n }),
        ]);
      await write(1);
      await expect(migrateWith(["007_outbox_traceparent.sql"])).resolves.toEqual(["007_outbox_traceparent.sql"]);
      await write(2);

      const publisher = new MemoryEventPublisher();
      const relay = new OutboxRelay({ store: new PostgresStore(probe), publisher, clock: new TestClock(), logger, pollMs: 10 });
      await expect(relay.runOnce()).resolves.toEqual({ published: 2, failed: false });
      expect(publisher.published.map(({ event, headers }) => ({ event, headers }))).toEqual([1, 2].map((n) => ({ event: { n }, headers: {} })));

      const older = await mkdtemp(join(tmpdir(), "tenants-older-"));
      try {
        for (const file of before) await copyFile(new URL(file, MIGRATIONS_DIR), join(older, file));
        await expect(runMigrations(probe, logger, pathToFileURL(`${older}/`))).resolves.toEqual([]);
      } finally {
        await rm(older, { recursive: true, force: true });
      }
    }));

  it("let the version before 008 go on working off the queue, and give its claims a token too", () =>
    upgrading(async (probe, migrateWith) => {
      await migrateWith(MIGRATIONS.slice(0, MIGRATIONS.indexOf("008_identity_sync_fencing.sql")));
      // The statements of that version.
      const before = {
        enqueue: (user: string) =>
          probe.query(
            `INSERT INTO shared.identity_sync (key, kind, target, due_at, created_at, updated_at) VALUES ('member/' || $1, 'member', $1, $2, $2, $2)
             ON CONFLICT (key) DO UPDATE SET version = EXCLUDED.version, due_at = EXCLUDED.due_at, attempts = 0, last_error = NULL, updated_at = EXCLUDED.updated_at`,
            [user, NOW],
          ),
        claim: (leaseUntil: Date, now: Date) =>
          probe.query(
            `UPDATE shared.identity_sync SET lease_until = $3
              WHERE key IN (SELECT key FROM shared.identity_sync WHERE due_at <= $2 AND (lease_until IS NULL OR lease_until <= $2) ORDER BY due_at, key LIMIT $1 FOR UPDATE SKIP LOCKED)
             RETURNING key, kind, target, version, attempts`,
            [5, now, leaseUntil],
          ),
        complete: (key: string, version: number) =>
          probe.query(
            `WITH finished AS (DELETE FROM shared.identity_sync WHERE key = $1 AND version = $2 RETURNING key)
             UPDATE shared.identity_sync SET lease_until = NULL WHERE key = $1 AND version <> $2`,
            [key, version],
          ),
      };
      const after = new PostgresStore(probe);
      const enqueue = (user: string) => after.transaction((r) => r.identitySync.enqueue("member", user, NOW));
      const at = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000);
      const row = async (user: string) => (await probe.query("SELECT version, lease_until, lease_token, attempts FROM shared.identity_sync WHERE target = $1", [user])).rows[0] as unknown;

      await before.enqueue("claimed-before");
      await before.claim(at(2), NOW);
      await expect(migrateWith(["008_identity_sync_fencing.sql"])).resolves.toEqual(["008_identity_sync_fencing.sql"]);
      expect(await row("claimed-before")).toEqual({ version: "1", lease_until: at(2), lease_token: null, attempts: 0 });
      await before.complete("member/claimed-before", 1);
      expect(await row("claimed-before")).toBeUndefined();
      await migrateWith(MIGRATIONS.slice(MIGRATIONS.indexOf("008_identity_sync_fencing.sql") + 1));

      // Claimed by the new version, which is slow, and then by the one before.
      await enqueue("user-1");
      const [late] = await after.claimIdentitySync(5, at(2), NOW);
      if (late === undefined) throw new Error("nothing was due");
      expect((await before.claim(at(4), at(2))).rows).toEqual([{ key: "member/user-1", kind: "member", target: "user-1", version: "2", attempts: 0 }]);
      const taken = { version: "2", lease_until: at(4), lease_token: "2", attempts: 0 };
      expect(await row("user-1")).toEqual(taken);
      await after.failIdentitySync(late, "late", at(9));
      await after.completeIdentitySync(late);
      expect(await row("user-1")).toEqual(taken);

      await before.complete("member/user-1", 2);
      expect(await row("user-1")).toBeUndefined();

      // It takes what the daily check has queued like any other item, and queues a change over it.
      await probe.query("INSERT INTO shared.tenants (id, name, slug, status, created_by, created_at) VALUES ($1, 'Acme', 'acme', 'active', 'a', now())", [T1]);
      await probe.query("INSERT INTO shared.memberships (tenant_id, user_id, role, joined_at, updated_at) VALUES ($1, 'user-3', 'tenant-admin', now(), now())", [T1]);
      // The first of them comes a day after the update: until then both may run, and to it each such row is a change that waits.
      const now = Date.now();
      await expect(after.queueRoutineChecks(new Date(now - 86_400_000), new Date(now), 0)).resolves.toBe(0);
      await probe.query("UPDATE shared.identity_checks SET queued_at = '-infinity'");
      await expect(after.queueRoutineChecks(NOW, NOW, 0)).resolves.toBe(2);
      expect((await before.claim(at(2), NOW)).rows.map(({ key }: { key: string }) => key).sort()).toEqual(["member/user-3", `tenant/${T1}`]);
      await probe.query("UPDATE shared.identity_sync SET key = 'member/user-2', kind = 'member', target = 'user-2' WHERE kind = 'tenant'");
      await before.enqueue("user-2");
      expect(await row("user-2")).toMatchObject({ lease_until: at(2), attempts: 0 });
    }));

  it("let the version before 009 go on issuing invites, and give its invites an id too", () =>
    upgrading(async (probe, migrateWith) => {
      await migrateWith(MIGRATIONS.slice(0, MIGRATIONS.indexOf("009_invite_ids.sql")));
      await probe.query("INSERT INTO shared.tenants (id, name, slug, status, created_by, created_at) VALUES ($1, 'Acme', 'acme', 'active', 'a', now())", [T1]);
      // The statement of that version.
      const issue = (hash: string, seconds: number) =>
        probe.query(
          `INSERT INTO shared.invite_codes (code_hash, tenant_id, role, max_uses, uses, expires_at, created_by, created_at)
           VALUES ($1, $2, 'trader', 1, 0, '2027-01-01T00:00:00Z', 'admin', $3)`,
          [hash, T1, new Date(NOW.getTime() + seconds * 1000)],
        );
      await issue("one", 1);
      await issue("two", 2);
      await expect(migrateWith(["009_invite_ids.sql"])).resolves.toEqual(["009_invite_ids.sql"]);
      await issue("three", 3);

      const after = new PostgresStore(probe).repositories.invites;
      const open = await after.listOpen(T1, NOW, 10, null);
      expect(open.map(({ codeHash }) => codeHash)).toEqual(["one", "two", "three"]);
      expect(new Set(open.map(({ id }) => id)).size).toBe(3);
      await after.revoke(T1, open[1]?.id ?? "");
      expect((await after.listOpen(T1, NOW, 10, null)).map(({ codeHash }) => codeHash)).toEqual(["one", "three"]);
    }));

  it("leave a table alone that is in use for more than two seconds, let its writers through, and change it at the next try", () =>
    upgrading(async (busy, migrateWith) => {
      await migrateWith(MIGRATIONS.slice(0, MIGRATIONS.indexOf("007_outbox_traceparent.sql")));
      const user = await busy.connect();
      try {
        // The version before, in the middle of its work.
        await user.query("BEGIN");
        await user.query("LOCK TABLE shared.outbox IN ROW EXCLUSIVE MODE");
        const refused = expect(migrateWith(["007_outbox_traceparent.sql"])).rejects.toMatchObject({ code: "55P03" });
        await new Promise((resolve) => setTimeout(resolve, 500));
        // Behind the ALTER, and still within the limit of its statement.
        await busy.query("INSERT INTO shared.outbox (id, aggregate_id, subject, type, payload, created_at) VALUES ('00000000-0000-7000-8000-000000000001', 'a', 'chance.tenants.Probe', 'probe', '{}', now())");
        await refused;
        await user.query("COMMIT");
      } finally {
        user.release();
      }
      await expect(migrateWith(["007_outbox_traceparent.sql"])).resolves.toEqual(["007_outbox_traceparent.sql"]);
    }));

  it("roll a failing file back completely and record nothing of it", async () => {
    const directory = await mkdtemp(join(tmpdir(), "tenants-migrations-"));
    try {
      await writeFile(join(directory, "901_broken.sql"), "CREATE TABLE shared.half (id integer);\nSELECT no_such_function();\n");
      await expect(runMigrations(pool, logger, pathToFileURL(`${directory}/`))).rejects.toThrow("no_such_function");
      expect(await count("SELECT 1 FROM pg_tables WHERE schemaname = 'shared' AND tablename = 'half'")).toBe(0);
      expect(await count("SELECT 1 FROM shared.schema_migrations WHERE version = '901_broken.sql'")).toBe(0);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe("constraints are the last guard", () => {
  it("refuse a malformed slug, an unknown status and a slug that is taken", async () => {
    const insert = (slug: string, status = "active") =>
      pool.query("INSERT INTO shared.tenants (id, name, slug, status, created_by, created_at) VALUES ($1, 'n', $2, $3, 'a', now())", [T1, slug, status]);
    for (const slug of ["Bad Slug", "-bad", "ab"]) await expect(insert(slug), slug).rejects.toMatchObject({ code: "23514" });
    await expect(insert("good-slug", "deleted")).rejects.toMatchObject({ code: "23514" });
    await insert("good-slug");
    await expect(insertTenant(T2, "good-slug")).rejects.toMatchObject({ code: "slug_taken" });
  });

  it("keep invite uses within 0..max_uses", async () => {
    await insertTenant(T1, "tenant-one");
    const insert = (hash: string, maxUses: number, uses: number) =>
      pool.query(
        "INSERT INTO shared.invite_codes (code_hash, tenant_id, role, max_uses, uses, expires_at, created_by, created_at) VALUES ($1, $2, 'trader', $3, $4, now(), 'a', now())",
        [hash, T1, maxUses, uses],
      );
    await insert("h1", 2, 2);
    for (const [hash, maxUses, uses] of [["h2", 0, 0], ["h3", 1, 2], ["h4", 1, -1]] as const) {
      await expect(insert(hash, maxUses, uses), hash).rejects.toMatchObject({ code: "23514" });
    }
    await expect(store.repositories.invites.incrementUses("h1")).rejects.toMatchObject({ code: "23514" });
  });

  it("let a user belong to several tenants, and refuse a role outside the two, a membership of no tenant and a second one of the same pair", async () => {
    await insertTenant(T1, "tenant-one");
    await insertTenant(T2, "tenant-two");
    const insert = (tenantId: string, userId: string, role = "trader") =>
      pool.query("INSERT INTO shared.memberships (tenant_id, user_id, role, joined_at, updated_at) VALUES ($1, $2, $3, now(), now())", [tenantId, userId, role]);
    await insert(T1, "user-1");
    await insert(T2, "user-1", "tenant-admin");
    await expect(insert(T2, "user-1")).rejects.toMatchObject({ code: "23505" });
    await expect(insert(T1, "user-2", "owner")).rejects.toMatchObject({ code: "23514" });
    await expect(insert("00000000-0000-7000-8000-0000000000ff", "user-3")).rejects.toMatchObject({ code: "23503" });
    await expect(
      store.transaction((r) => r.memberships.insert({ tenantId: T1, userId: "user-1", role: "trader", joinedAt: NOW, updatedAt: NOW })),
    ).rejects.toMatchObject({ code: "already_member" });
  });
});

describe("row-level security", () => {
  /** What a query without any condition finds as the service, after these settings of its transaction. */
  const seen = async (table: "memberships" | "invite_codes", settings: Record<string, string>, sql = `SELECT tenant_id FROM shared.${table}`) => {
    const client = await database.service.connect();
    try {
      await client.query("BEGIN");
      for (const [name, value] of Object.entries(settings)) await client.query("SELECT set_config($1, $2, true)", [name, value]);
      return (await client.query<{ tenant_id: string }>(sql)).rows.map((row) => row.tenant_id).sort();
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  };

  beforeEach(async () => {
    for (const [id, slug] of [[T1, "tenant-one"], [T2, "tenant-two"]] as const) {
      await insertTenant(id, slug);
      await store.repositories.memberships.insert({ tenantId: id, userId: "both", role: "trader", joinedAt: NOW, updatedAt: NOW });
      await store.repositories.memberships.insert({ tenantId: id, userId: `only-${slug}`, role: "trader", joinedAt: NOW, updatedAt: NOW });
      await store.repositories.invites.insert(newInvite({ id: randomUUID(), tenantId: id, code: slug, role: "trader", maxUses: 1, expiresInHours: 1, createdBy: "a", now: NOW }));
    }
  });

  it("binds the service's role, though it owns the tables", async () => {
    expect(await abovePolicies(database.service)).toBe(false);
    expect(await abovePolicies(pool)).toBe(true);
  });

  it("shows nothing to a statement that names neither a tenant, a user nor a code", async () => {
    const nothing: Record<string, string>[] = [{}, { "app.tenant_id": "", "app.user_id": "", "app.invite_code": "", "app.platform": "" }];
    for (const settings of nothing) {
      expect(await seen("memberships", settings)).toEqual([]);
      expect(await seen("invite_codes", settings)).toEqual([]);
    }
  });

  it("shows only what the settings name, although the query has no condition", async () => {
    expect(await seen("memberships", { "app.tenant_id": T1 })).toEqual([T1, T1]);
    expect(await seen("memberships", { "app.user_id": "both" })).toEqual([T1, T2]);
    expect(await seen("memberships", { "app.platform": "on" })).toHaveLength(4);
    expect(await seen("invite_codes", { "app.tenant_id": T2 })).toEqual([T2]);
    expect(await seen("invite_codes", { "app.invite_code": hashInviteCode("tenant-one") })).toEqual([T1]);
    expect(await seen("invite_codes", { "app.user_id": "both" })).toEqual([]);
  });

  it("changes no row of another tenant, and none at all for a user or the platform", async () => {
    const promote = "UPDATE shared.memberships SET role = 'tenant-admin' RETURNING tenant_id";
    expect(await seen("memberships", { "app.tenant_id": T1 }, promote)).toEqual([T1, T1]);
    expect(await seen("memberships", { "app.user_id": "both" }, promote)).toEqual([]);
    expect(await seen("memberships", { "app.platform": "on" }, promote)).toEqual([]);
    const insert = `INSERT INTO shared.memberships (tenant_id, user_id, role, joined_at, updated_at) VALUES ('${T2}', 'intruder', 'tenant-admin', now(), now()) RETURNING tenant_id`;
    await expect(seen("memberships", { "app.tenant_id": T1 }, insert)).rejects.toMatchObject({ code: "42501" });
    await expect(seen("memberships", { "app.tenant_id": T1 }, `UPDATE shared.memberships SET tenant_id = '${T2}' WHERE user_id = 'only-tenant-one' RETURNING tenant_id`)).rejects.toMatchObject({ code: "42501" });
    expect(await seen("invite_codes", { "app.invite_code": hashInviteCode("tenant-one") }, "DELETE FROM shared.invite_codes RETURNING tenant_id")).toEqual([]);
  });

  it("leaves nothing of a scope behind, neither in the transaction nor on the pooled connection", async () => {
    await store.transaction(async (r) => {
      expect(await r.memberships.find(T1, "both")).not.toBeNull();
      expect((await r.memberships.listByUser("both", 10, null)).map(({ membership }) => membership.tenantId)).toEqual([T1, T2]);
      expect(await r.memberships.countAdmins(T2)).toBe(0);
    });
    const left = await Promise.all(Array.from({ length: 8 }, () => database.service.query<{ rows: number }>("SELECT count(*)::int AS rows FROM shared.memberships")));
    expect(left.map(({ rows }) => rows[0]?.rows)).toEqual(Array.from({ length: 8 }, () => 0));
  });
});

describe("transactions", () => {
  it("roll every statement back when the work fails", async () => {
    await expect(
      store.transaction(async (r) => {
        await r.tenants.insert(newTenant({ id: T1, name: "x", slug: "rolled-back", createdBy: "a", now: NOW }));
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(await count("SELECT 1 FROM shared.tenants")).toBe(0);
  });

  it("commit the tenant, its founder's membership, their outbox rows and identity-sync items together", async () => {
    const { tenant } = await new CreateTenant(depsOver(store), TEST_LIMITS).execute({ name: "Acme", slug: "acme", emailVerified: true, caller: caller("founder") });

    await expect(store.repositories.tenants.findById(tenant.id)).resolves.toEqual(tenant);
    await expect(store.repositories.tenants.findBySlug("acme")).resolves.toEqual(tenant);
    expect((await pool.query("SELECT tenant_id, user_id, role FROM shared.memberships")).rows).toEqual([{ tenant_id: tenant.id, user_id: "founder", role: "tenant-admin" }]);
    const outbox = await pool.query<{ subject: string; aggregate_id: string }>("SELECT subject, aggregate_id FROM shared.outbox ORDER BY subject");
    expect(outbox.rows).toEqual([
      { subject: `chance.tenants.MemberJoined.${tenant.id}`, aggregate_id: "founder" },
      { subject: `chance.tenants.TenantCreated.${tenant.id}`, aggregate_id: tenant.id },
    ]);
    expect((await pool.query("SELECT key, attempts, lease_until FROM shared.identity_sync ORDER BY key")).rows).toEqual([
      { key: "member/founder", attempts: 0, lease_until: null },
      { key: `tenant/${tenant.id}`, attempts: 0, lease_until: null },
    ]);
  });

  it("answer the store's ping", async () => {
    await expect(store.ping()).resolves.toBeUndefined();
  });
});

describe("use cases over PostgreSQL", () => {
  it("let one of two users win a single-use invite", async () => {
    const deps = depsOver(store);
    const invite = await acmeInvite(deps);
    const accept = new AcceptInvite(deps);

    const settled = await Promise.allSettled([
      accept.execute({ code: invite.code, caller: caller("user-1") }),
      accept.execute({ code: invite.code, caller: caller("user-2") }),
    ]);

    expect(settled.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(settled.find((result) => result.status === "rejected")).toMatchObject({ reason: { code: "invite_used_up" } });
    expect((await pool.query("SELECT uses FROM shared.invite_codes")).rows).toEqual([{ uses: 1 }]);
    expect(await count("SELECT 1 FROM shared.memberships WHERE user_id <> 'founder'")).toBe(1);
  });

  it("make one membership of the same user's two simultaneous requests", async () => {
    const deps = depsOver(store);
    const invite = await acmeInvite(deps);
    const tenant = { id: invite.tenantId };
    const accept = new AcceptInvite(deps);

    const answers = await Promise.all([
      accept.execute({ code: invite.code, caller: caller("user-1", 1) }),
      accept.execute({ code: invite.code, caller: caller("user-1", 2) }),
    ]);

    expect(answers).toEqual([
      { tenantId: tenant.id, role: "tenant-admin" },
      { tenantId: tenant.id, role: "tenant-admin" },
    ]);
    expect(await count("SELECT 1 FROM shared.memberships WHERE user_id = 'user-1'")).toBe(1);
    expect(await count("SELECT 1 FROM shared.outbox WHERE type = 'si.chance.tenants.MemberJoined.v1' AND aggregate_id = 'user-1'")).toBe(1);
  });

  it("let a user join two tenants at the same moment: two memberships, both invites used, one queue item", async () => {
    const deps = depsOver(store);
    const one = await acmeInvite(deps, "one");
    const two = await acmeInvite(deps, "two");
    const accept = new AcceptInvite(deps);

    const answers = await Promise.all([
      accept.execute({ code: one.code, caller: caller("user-1", 1) }),
      accept.execute({ code: two.code, caller: caller("user-1", 2) }),
    ]);

    expect(answers.map((answer) => answer.tenantId).sort()).toEqual([one.tenantId, two.tenantId].sort());
    expect(await count("SELECT 1 FROM shared.memberships WHERE user_id = 'user-1'")).toBe(2);
    expect((await pool.query("SELECT sum(uses)::int AS used FROM shared.invite_codes")).rows).toEqual([{ used: 2 }]);
    expect(await count("SELECT 1 FROM shared.identity_sync WHERE kind = 'member' AND target = 'user-1'")).toBe(1);
  });

  it("let one of a user's two simultaneous creations at the limit through", async () => {
    const deps = depsOver(store);
    const create = new CreateTenant(deps, { perUserMax: 2, perHourMax: 100, open: true });
    await create.execute({ name: "First", slug: "first", emailVerified: true, caller: caller("user-1") });

    const settled = await Promise.allSettled([
      create.execute({ name: "Second", slug: "second", emailVerified: true, caller: caller("user-1", 2) }),
      create.execute({ name: "Third", slug: "third", emailVerified: true, caller: caller("user-1", 3) }),
    ]);

    expect(settled.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(settled.find((result) => result.status === "rejected")).toMatchObject({ reason: { code: "tenant_limit_reached" } });
    expect(await count("SELECT 1 FROM shared.tenants WHERE created_by = 'user-1'")).toBe(2);
    expect(await count("SELECT 1 FROM shared.memberships WHERE user_id = 'user-1'")).toBe(2);
  });

  it("make no more organizations than the hour has left, however many users ask at once", async () => {
    const create = new CreateTenant(depsOver(store), { perUserMax: 3, perHourMax: 4, open: true });
    const ask = (n: number) => create.execute({ name: `T${n}`, slug: `t-${n}`, emailVerified: true, caller: caller(`user-${n}`, n) });

    const settled = await Promise.allSettled(Array.from({ length: 12 }, (_, n) => ask(n)));

    expect(settled.filter(({ status }) => status === "fulfilled")).toHaveLength(4);
    for (const result of settled) if (result.status === "rejected") expect(result.reason).toMatchObject({ code: "tenant_creation_busy", retryAfterSeconds: 3600 });
    expect(await count("SELECT 1 FROM shared.tenants")).toBe(4);
  });

  it("store a suspension with its reason and version, and a reactivation that clears them", async () => {
    const deps = depsOver(store);
    const { tenant } = await new CreateTenant(deps, TEST_LIMITS).execute({ name: "Acme", slug: "acme", emailVerified: true, caller: caller("founder") });

    const suspended = await new SuspendTenant(deps).execute({ tenantId: tenant.id, reason: "Spam", caller: caller("platform-1") });
    await expect(store.repositories.tenants.findById(tenant.id)).resolves.toEqual(suspended);
    expect(await count("SELECT 1 FROM shared.outbox WHERE type = 'si.chance.tenants.TenantSuspended.v1'")).toBe(1);

    const active = await new ReactivateTenant(deps).execute({ tenantId: tenant.id, caller: caller("platform-1") });
    expect(active).toMatchObject({ status: "active", statusVersion: 2, suspendedAt: null, suspendedReason: null });
    await expect(store.repositories.tenants.findById(tenant.id)).resolves.toEqual(active);
    // The row's constraints refuse a suspension without its reason.
    await expect(pool.query("UPDATE shared.tenants SET status = 'suspended' WHERE id = $1", [tenant.id])).rejects.toThrow(/tenants_suspension_complete/);
  });

  it("list tenants with member counts and a status filter, and members of one role", async () => {
    const deps = depsOver(store);
    const { tenant } = await new CreateTenant(deps, TEST_LIMITS).execute({ name: "Acme", slug: "acme", emailVerified: true, caller: caller("founder") });
    const invite = await new CreateInvite(deps, TEST_INVITES).execute({ tenantId: tenant.id, role: "trader", maxUses: 5, expiresInHours: 1, caller: caller("founder") });
    await new AcceptInvite(deps).execute({ code: invite.code, caller: caller("trader-1") });
    await new CreateTenant(deps, TEST_LIMITS).execute({ name: "Empty", slug: "empty", emailVerified: true, caller: caller("solo") });
    await new SuspendTenant(deps).execute({ tenantId: tenant.id, reason: "Spam", caller: caller("platform-1") });

    const all = await store.repositories.tenants.list(10, null, null);
    expect(all.map(({ tenant: row, memberCount }) => [row.slug, memberCount])).toEqual([["acme", 2], ["empty", 1]]);
    expect((await store.repositories.tenants.list(10, null, "suspended")).map(({ tenant: row }) => row.slug)).toEqual(["acme"]);
    expect((await store.repositories.memberships.list(tenant.id, 10, null, "trader")).map((member) => member.userId)).toEqual(["trader-1"]);
  });

  it("find the creation that used the hour up", async () => {
    const at = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000);
    await store.transaction(async (r) => {
      for (const [slug, minutes] of [["early", 0], ["mid", 30], ["late", 50]] as const) {
        await r.tenants.insert(newTenant({ id: `00000000-0000-7000-8000-00000000010${minutes / 10}`, name: slug, slug, createdBy: "u", now: at(minutes) }));
      }
    });

    const nth = (n: number, minutes: number) => store.repositories.tenants.nthNewestSince(n, at(minutes));
    await expect(Promise.all([nth(1, 0), nth(2, 0), nth(3, 0), nth(1, 50)])).resolves.toEqual([at(50), at(30), null, null]);
    await expect(store.repositories.tenants.countCreatedBy("u")).resolves.toBe(3);
  });

  it("list a user's organizations in the order of joining, page by page", async () => {
    const deps = depsOver(store);
    const create = new CreateTenant(deps, TEST_LIMITS);
    const joined: string[] = [];
    for (const slug of ["one", "two", "three"]) {
      const { tenant } = await create.execute({ name: slug, slug, emailVerified: true, caller: caller("user-1") });
      joined.push(tenant.id);
      (deps.clock as TestClock).tick();
    }
    const list = new ListMyOrganizations(store);

    const first = await list.execute({ userId: "user-1", limit: 2 });
    const second = await list.execute({ userId: "user-1", limit: 2, cursor: first.nextCursor ?? undefined });

    expect([...first.items, ...second.items].map((item) => item.tenantId)).toEqual(joined);
    expect(second.nextCursor).toBeNull();
    expect(first.items.every((item) => item.role === "tenant-admin" && item.alias === item.tenantId)).toBe(true);
    expect(first.identityPending).toBe(true);
    expect((await list.execute({ userId: "nobody" })).items).toEqual([]);
  });

  it("make one membership of a share join and an invite of the same user for the same tenant at the same moment", async () => {
    const deps = depsOver(store);
    const { tenant } = await new CreateTenant(deps, TEST_LIMITS).execute({ name: "Acme", slug: "acme", emailVerified: true, caller: caller("founder") });
    const invite = await new CreateInvite(deps, TEST_INVITES).execute({ tenantId: tenant.id, role: "tenant-admin", maxUses: 1, expiresInHours: 1, caller: caller("founder") });
    const markets = new FakeMarkets();
    markets.links.set(shareToken(1), { linkType: "everyone", tenantId: tenant.id, marketId: "018f3c1e-7a00-7000-8000-0000000000bb" });

    const [shared, invited] = await Promise.all([
      new ShareJoin(deps, markets, new TestFlags()).execute({ token: shareToken(1), email: null, emailVerified: false, caller: caller("user-1", 1) }),
      new AcceptInvite(deps).execute({ code: invite.code, caller: caller("user-1", 2) }),
    ]);

    // Whichever committed first decides the role; both answers name it.
    const rows = (await pool.query<{ role: string }>("SELECT role FROM shared.memberships WHERE user_id = 'user-1'")).rows;
    expect(rows).toHaveLength(1);
    expect([shared.role, invited.role]).toEqual([rows[0]?.role, rows[0]?.role]);
    expect(await count("SELECT 1 FROM shared.outbox WHERE type = 'si.chance.tenants.MemberJoined.v1' AND aggregate_id = 'user-1'")).toBe(1);
  });

  it("make both kinds of join wait for a suspension that holds the tenant row, and refuse them once it is committed", async () => {
    const deps = depsOver(store);
    const invite = await acmeInvite(deps);
    const markets = new FakeMarkets();
    markets.links.set(shareToken(1), { linkType: "everyone", tenantId: invite.tenantId, marketId: "018f3c1e-7a00-7000-8000-0000000000bb" });
    let commit = (): void => undefined;
    const untilCommit = new Promise<void>((resolve) => (commit = resolve));
    let locked = (): void => undefined;
    const untilLocked = new Promise<void>((resolve) => (locked = resolve));

    const suspension = store.transaction(async (r) => {
      const tenant = await r.tenants.findById(invite.tenantId, { lock: true });
      if (tenant) await r.tenants.updateStatus({ ...tenant, status: "suspended", statusVersion: 1, suspendedAt: NOW, suspendedReason: "Spam" });
      locked();
      await untilCommit;
    });
    await untilLocked;
    const joins = Promise.allSettled([
      new AcceptInvite(deps).execute({ code: invite.code, caller: caller("user-1") }),
      new ShareJoin(deps, markets, new TestFlags()).execute({ token: shareToken(1), email: null, emailVerified: false, caller: caller("user-2") }),
    ]);
    await new Promise((resolve) => setTimeout(resolve, 200));
    commit();
    await suspension;

    for (const join of await joins) expect(join).toMatchObject({ status: "rejected", reason: { code: "tenant_suspended" } });
    expect(await count("SELECT 1 FROM shared.memberships WHERE user_id <> 'founder'")).toBe(0);
  });

  it("show the joined membership with its tenant to GetMe", async () => {
    const deps = depsOver(store);
    const { tenant } = await new CreateTenant(deps, TEST_LIMITS).execute({ name: "Acme", slug: "acme", emailVerified: true, caller: caller("founder") });

    await expect(new GetMe(store).execute({ userId: "founder", tokenTenantId: null, tokenRoles: [] })).resolves.toMatchObject({
      tenantId: tenant.id,
      role: "tenant-admin",
    });
    await expect(store.repositories.memberships.listByUser("founder", 10, null)).resolves.toEqual([
      { membership: expect.objectContaining({ tenantId: tenant.id, role: "tenant-admin" }), tenant },
    ]);
  });

  it("let only one of two admins who demote each other at the same moment succeed", async () => {
    const { tenant, change } = await acmeWithAdmins(depsOver(store), "admin-a", "admin-b");

    const settled = await Promise.allSettled([
      change.execute({ tenantId: tenant.id, userId: "admin-a", role: "trader", caller: caller("admin-b") }),
      change.execute({ tenantId: tenant.id, userId: "admin-b", role: "trader", caller: caller("admin-a") }),
    ]);

    expect(settled.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"]);
    // The second one waited for the lock and then found its caller demoted.
    expect(settled.find((result) => result.status === "rejected")).toMatchObject({ reason: { code: "forbidden" } });
    expect(await count("SELECT 1 FROM shared.memberships WHERE role = 'tenant-admin'")).toBe(1);
  });

  it("make an invite wait for a demotion that holds the tenant row, and refuse it once the demotion is committed", async () => {
    const deps = depsOver(store);
    const { tenant } = await acmeWithAdmins(deps, "admin-a", "admin-b");
    let commit = (): void => undefined;
    const untilCommit = new Promise<void>((resolve) => (commit = resolve));
    let demoted = (): void => undefined;
    const untilDemoted = new Promise<void>((resolve) => (demoted = resolve));

    const demotion = store.transaction(async (r) => {
      await r.tenants.findById(tenant.id, { lock: true });
      await r.memberships.updateRole(tenant.id, "admin-b", "trader", NOW);
      demoted();
      await untilCommit;
    });
    await untilDemoted;
    let answered = false;
    const invite = new CreateInvite(deps, TEST_INVITES)
      .execute({ tenantId: tenant.id, role: "tenant-admin", maxUses: 1, expiresInHours: 1, caller: caller("admin-b") })
      .then(
        () => "issued",
        (error: unknown) => error,
      )
      .finally(() => (answered = true));
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(answered).toBe(false);

    commit();
    await demotion;
    await expect(invite).resolves.toMatchObject({ kind: "forbidden", code: "forbidden" });
    expect(await count("SELECT 1 FROM shared.invite_codes WHERE created_by = 'admin-b'")).toBe(0);
    await expect(new ListMembers(store).execute({ tenantId: tenant.id, callerId: "admin-b" })).rejects.toMatchObject({ kind: "forbidden", code: "forbidden" });
    await expect(new ListMembers(store).execute({ tenantId: tenant.id, callerId: "admin-a" })).resolves.toMatchObject({ items: [{ userId: "admin-a" }, { userId: "admin-b", role: "trader" }] });
  });

  it("take a demoted admin's open admin invites with the role, and none that is used up, expired, for traders or someone else's", async () => {
    const deps = depsOver(store);
    const { tenant, change } = await acmeWithAdmins(deps, "admin-a", "admin-b");
    await insertTenant(T2, "other");
    await pool.query("TRUNCATE shared.invite_codes");
    const insert = async (name: string, invite: Partial<Parameters<typeof newInvite>[0]> = {}, uses = 0) => {
      const row = newInvite({ id: randomUUID(), code: name, tenantId: tenant.id, role: "tenant-admin", maxUses: 2, expiresInHours: 24, createdBy: "admin-b", now: deps.clock.now(), ...invite });
      await store.repositories.invites.insert({ ...row, uses });
    };
    await insert("open");
    await insert("begun", {}, 1);
    await insert("used-up", {}, 2);
    await insert("expired", { now: new Date(deps.clock.now().getTime() - 24 * 3_600_000) });
    await insert("for-traders", { role: "trader" });
    await insert("of-admin-a", { createdBy: "admin-a" });
    await insert("elsewhere", { tenantId: T2 });

    await change.execute({ tenantId: tenant.id, userId: "admin-b", role: "trader", caller: caller("admin-a") });

    const left = new Set((await pool.query<{ code_hash: string }>("SELECT code_hash FROM shared.invite_codes")).rows.map((row) => row.code_hash));
    expect(["open", "begun", "used-up", "expired", "for-traders", "of-admin-a", "elsewhere"].filter((name) => left.has(hashInviteCode(name)))).toEqual([
      "used-up",
      "expired",
      "for-traders",
      "of-admin-a",
      "elsewhere",
    ]);
  });

  it("let a join and the demotion of the invite's maker at the same moment end one after the other", async () => {
    const deps = depsOver(store);
    const { tenant, change } = await acmeWithAdmins(deps, "admin-a", "admin-b");
    for (let round = 1; round <= 10; round += 1) {
      const invite = await new CreateInvite(deps, TEST_INVITES).execute({ tenantId: tenant.id, role: "tenant-admin", maxUses: 5, expiresInHours: 1, caller: caller("admin-b") });
      const [join, demotion] = await Promise.allSettled([
        new AcceptInvite(deps).execute({ code: invite.code, caller: caller(`user-${round}`) }),
        change.execute({ tenantId: tenant.id, userId: "admin-b", role: "trader", caller: caller("admin-a") }),
      ]);
      expect(demotion.status).toBe("fulfilled");
      if (join.status === "rejected") expect(join.reason).toMatchObject({ code: "invite_not_found" });
      await change.execute({ tenantId: tenant.id, userId: "admin-b", role: "tenant-admin", caller: caller("admin-a") });
    }
  });

  it("apply the same demotion sent twice at once one time, with one event", async () => {
    const { tenant, change } = await acmeWithAdmins(depsOver(store), "admin-a", "admin-b", "admin-c");
    await pool.query("TRUNCATE shared.outbox");

    const answers = await Promise.all(
      ["admin-a", "admin-b"].map((by, request) => change.execute({ tenantId: tenant.id, userId: "admin-c", role: "trader", caller: caller(by, request) })),
    );

    expect(answers.map((membership) => membership.role)).toEqual(["trader", "trader"]);
    const { rows } = await pool.query<{ type: string; payload: { data: { oldRole: string; newRole: string } } }>("SELECT type, payload FROM shared.outbox");
    expect(rows).toEqual([
      { type: "si.chance.tenants.MemberRoleChanged.v1", payload: expect.objectContaining({ data: expect.objectContaining({ oldRole: "tenant-admin", newRole: "trader" }) }) },
    ]);
  });

  it("make only as many admins as the day has left, also at the same moment, and count each organization alone", async () => {
    const deps = depsOver(store);
    const { tenant } = await acmeWithAdmins(deps, "admin-a", "admin-b", "admin-c", "admin-d");
    const { tenant: other } = await new CreateTenant(deps, TEST_LIMITS).execute({ name: "Other", slug: "other", emailVerified: true, caller: caller("admin-a") });
    const change = new ChangeMemberRole(deps, 5);
    const members = ["admin-b", "admin-c", "admin-d"];
    const all = (role: "trader" | "tenant-admin") =>
      Promise.allSettled(members.map((userId) => change.execute({ tenantId: tenant.id, userId, role, caller: caller("admin-a") })));
    await all("trader");

    const settled = await all("tenant-admin");

    expect(settled.map(({ status }) => status).sort()).toEqual(["fulfilled", "fulfilled", "rejected"]);
    expect(settled.find(({ status }) => status === "rejected")).toMatchObject({ reason: { code: "role_change_busy", retryAfterSeconds: 86_400 } });
    const { outbox } = store.repositories;
    const since = new Date(deps.clock.now().getTime() - 86_400_000);
    const nth = (n: number, tenantId: string, after: Date) => outbox.nthNewestSince(`chance.tenants.MemberRoleChanged.${tenantId}`, n, after);
    const now = deps.clock.now();
    expect(await Promise.all([nth(5, tenant.id, since), nth(6, tenant.id, since), nth(1, tenant.id, now), nth(1, other.id, since)])).toEqual([now, null, null, null]);
  });

  it("make only as many invites as the hour has left, also at the same moment, and count each organization alone", async () => {
    const deps = depsOver(store);
    const { tenant } = await acmeWithAdmins(deps, "admin-a");
    const { tenant: other } = await new CreateTenant(deps, TEST_LIMITS).execute({ name: "Other", slug: "other", emailVerified: true, caller: caller("admin-a") });
    await pool.query("TRUNCATE shared.invite_codes");
    const invites = new CreateInvite(deps, 3);
    const issue = (tenantId: string) => invites.execute({ tenantId, role: "tenant-admin", maxUses: 1, expiresInHours: 1, caller: caller("admin-a") });

    const settled = await Promise.allSettled(Array.from({ length: 5 }, () => issue(tenant.id)));

    expect(settled.map(({ status }) => status).sort()).toEqual(["fulfilled", "fulfilled", "fulfilled", "rejected", "rejected"]);
    expect(settled.find(({ status }) => status === "rejected")).toMatchObject({ reason: { code: "invite_creation_busy", retryAfterSeconds: 3600 } });
    await expect(issue(other.id)).resolves.toMatchObject({ role: "tenant-admin" });
    const now = deps.clock.now();
    const nth = (n: number, after: number) => store.repositories.invites.nthNewestSince(tenant.id, n, new Date(after));
    expect(await Promise.all([nth(3, now.getTime() - 1), nth(4, now.getTime() - 1), nth(1, now.getTime())])).toEqual([now, null, null]);
  });

  it("answer 404 for an unknown member or tenant and leave the tenant row unlocked", async () => {
    const { tenant, change } = await acmeWithAdmins(depsOver(store), "founder");

    await expect(change.execute({ tenantId: tenant.id, userId: "nobody", role: "trader", caller: caller("founder") })).rejects.toMatchObject({ code: "member_not_found" });
    await expect(change.execute({ tenantId: T2, userId: "founder", role: "trader", caller: caller("founder") })).rejects.toMatchObject({ code: "member_not_found" });
    await expect(store.transaction((r) => r.memberships.updateRole(tenant.id, "nobody", "trader", NOW))).rejects.toMatchObject({ code: "member_not_found" });

    // NOWAIT fails at once on a lock that a failed change left behind.
    await expect(pool.query("SELECT id FROM shared.tenants WHERE id = $1 FOR UPDATE NOWAIT", [tenant.id])).resolves.toMatchObject({ rowCount: 1 });
  });

  it("list a tenant's members in join order and count its admins", async () => {
    const deps = depsOver(store);
    const { tenant, change } = await acmeWithAdmins(deps, "founder", "zed", "amy", "kim");
    await change.execute({ tenantId: tenant.id, userId: "amy", role: "trader", caller: caller("founder") });

    const list = new ListMembers(store);
    const first = await list.execute({ tenantId: tenant.id, callerId: "founder", limit: 3 });
    const rest = await list.execute({ tenantId: tenant.id, callerId: "founder", limit: 3, cursor: first.nextCursor ?? undefined });

    expect([...first.items, ...rest.items].map((member) => `${member.userId}:${member.role}`)).toEqual([
      "founder:tenant-admin",
      "zed:tenant-admin",
      "amy:trader",
      "kim:tenant-admin",
    ]);
    expect(rest.nextCursor).toBeNull();
    await expect(store.repositories.memberships.countAdmins(tenant.id)).resolves.toBe(3);
    await expect(store.repositories.memberships.countAdmins(T2)).resolves.toBe(0);
  });

  it("page through a tenant's open invites, those of one millisecond by their id", async () => {
    await insertTenant(T1, "acme");
    await insertTenant(T2, "other");
    const insert = async (code: string, invite: Partial<Parameters<typeof newInvite>[0]> = {}, uses = 0) => {
      const row = newInvite({ id: randomUUID(), code, tenantId: T1, role: "trader", maxUses: 2, expiresInHours: 1, createdBy: "admin", now: NOW, ...invite });
      await store.repositories.invites.insert({ ...row, uses });
      return row.id;
    };
    const sameTime = [await insert("a"), await insert("b"), await insert("c")].sort();
    const last = await insert("d", { now: new Date(NOW.getTime() + 1) }, 1);
    await insert("used-up", {}, 2);
    await insert("expired", { now: new Date(NOW.getTime() - 3_600_000) });
    await insert("elsewhere", { tenantId: T2 });

    const { invites } = store.repositories;
    const first = await invites.listOpen(T1, NOW, 2, null);
    const next = await invites.listOpen(T1, NOW, 10, { at: NOW, key: first[1]?.id ?? "" });

    expect([...first, ...next].map(({ id }) => id)).toEqual([...sameTime, last]);
    expect(next.at(-1)).toMatchObject({ uses: 1, maxUses: 2, createdBy: "admin", createdAt: new Date(NOW.getTime() + 1) });
  });

  it("answer crafted cursors with a validation error, never with a database error", async () => {
    const deps = depsOver(store);
    const { tenant } = await new CreateTenant(deps, TEST_LIMITS).execute({ name: "Acme", slug: "acme", emailVerified: true, caller: caller("platform-1") });
    const forged = (key: string) => Buffer.from(JSON.stringify({ a: "2026-11-01T10:00:00.000Z", k: key }), "utf8").toString("base64url");

    // Each of these would have reached PostgreSQL as a uuid or text parameter it refuses.
    await expect(new ListTenants(store).execute({ cursor: forged("not-a-uuid") })).rejects.toMatchObject({ kind: "validation", fields: [{ field: "cursor" }] });
    for (const key of ["nul\u0000", "x".repeat(256)]) {
      await expect(new ListMembers(store).execute({ tenantId: tenant.id, callerId: "platform-1", cursor: forged(key) })).rejects.toMatchObject({ kind: "validation" });
    }
  });

  it("refuse a tenant name with NUL before the database sees it", async () => {
    await expect(new CreateTenant(depsOver(store), TEST_LIMITS).execute({ name: "Acme\u0000", slug: "acme", emailVerified: true, caller: caller("platform-1") })).rejects.toMatchObject({
      kind: "validation",
      fields: [{ field: "name" }],
    });
    expect(await count("SELECT 1 FROM shared.tenants")).toBe(0);
  });

  it("page through tenants with a keyset cursor", async () => {
    const deps = depsOver(store);
    const create = new CreateTenant(deps, TEST_LIMITS);
    for (const slug of ["alpha", "bravo", "charlie", "delta", "echo"]) {
      (deps.clock as TestClock).tick();
      await create.execute({ name: slug, slug, emailVerified: true, caller: caller("platform-1") });
    }
    const list = new ListTenants(store);
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await list.execute({ limit: 2, cursor });
      seen.push(...page.items.map(({ tenant }) => tenant.slug));
      cursor = page.nextCursor ?? undefined;
    } while (cursor !== undefined);
    expect(seen).toEqual(["alpha", "bravo", "charlie", "delta", "echo"]);
  });
});

describe("outbox", () => {
  /** The n-th of a few events, written n ms after NOW so the order is known. */
  const message = (n: number): OutboxMessage => {
    const id = `00000000-0000-7000-8000-${String(n).padStart(12, "0")}`;
    const createdAt = new Date(NOW.getTime() + n);
    const payload = {
      specversion: "1.0",
      id,
      source: "/chance/tenants",
      type: "si.chance.tenants.TenantCreated.v1",
      subject: `tenant/${T1}`,
      time: createdAt.toISOString(),
      datacontenttype: "application/json",
      tenantid: T1,
      correlationid: "corr",
      causationid: "req",
      data: { n },
    } as const;
    return { id, aggregateId: T1, subject: `chance.tenants.TenantCreated.${T1}`, type: payload.type, payload, createdAt };
  };

  const addEvents = (count: number) =>
    store.transaction(async (r) => {
      for (let n = 1; n <= count; n += 1) await r.outbox.add(message(n));
    });

  it("lets one relay claim at a time: a second claim gets nothing until the first transaction ends", async () => {
    await addEvents(3);

    const [first, second] = await store.transaction(async (r) => {
      const claimed = await r.outbox.claimBatch(2);
      return [claimed, await store.transaction((other) => other.outbox.claimBatch(2))];
    });

    expect(first?.map((row) => row.id)).toEqual([message(1).id, message(2).id]);
    expect(second).toEqual([]);
    await expect(store.transaction((r) => r.outbox.claimBatch(5))).resolves.toHaveLength(3);
  });

  it("frees the lock when the claiming transaction fails", async () => {
    await addEvents(1);
    await expect(
      store.transaction(async (r) => {
        await r.outbox.claimBatch(5);
        throw new Error("the publish broke down");
      }),
    ).rejects.toThrow("the publish broke down");

    await expect(store.transaction((r) => r.outbox.claimBatch(5))).resolves.toHaveLength(1);
  });

  it("keeps the order with two relays running at once", async () => {
    await addEvents(12);
    const publisher = new MemoryEventPublisher();
    const publish = publisher.publish.bind(publisher);
    // Slow enough that the other relay polls while a batch is still on its way.
    publisher.publish = async (subject, event, messageId) => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      await publish(subject, event, messageId);
    };
    const relays = [1, 2].map(() => new OutboxRelay({ store, publisher, clock: new TestClock(), logger, pollMs: 10, batchSize: 3 }));

    while (publisher.published.length < 12) await Promise.all(relays.map((relay) => relay.runOnce()));

    expect(publisher.published.map((published) => published.messageId)).toEqual(Array.from({ length: 12 }, (_, n) => message(n + 1).id));
  });

  it("deletes the rows published before the cutoff, and never an unpublished one", async () => {
    const { outbox } = store.repositories;
    await expect(outbox.oldestWaiting()).resolves.toBeNull();
    await addEvents(3);
    await expect(outbox.oldestWaiting()).resolves.toEqual(message(1).createdAt);
    const at = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000);
    await store.transaction(async (r) => {
      await r.outbox.markPublished(message(1).id, at(1));
      await r.outbox.markPublished(message(2).id, at(10));
    });

    await expect(outbox.oldestWaiting()).resolves.toEqual(message(3).createdAt);

    await expect(outbox.purgePublished(at(5))).resolves.toBe(1);
    await expect(outbox.purgePublished(at(60))).resolves.toBe(1);

    const { rows } = await pool.query<{ id: string; published_at: Date | null }>("SELECT id, published_at FROM shared.outbox");
    expect(rows).toEqual([{ id: message(3).id, published_at: null }]);
  });

  it("finds the rows of a purge and of the limit on role changes through an index, however many there are", async () => {
    await pool.query(
      `INSERT INTO shared.outbox (id, aggregate_id, subject, type, payload, created_at, published_at)
       SELECT gen_random_uuid(), 'a', 'chance.tenants.Probe.' || n % 50, 'probe', '{}', $1::timestamptz + n * interval '1 s', $1::timestamptz + n * interval '1 s'
         FROM generate_series(1, 5000) AS n`,
      [NOW],
    );
    await pool.query("ANALYZE shared.outbox");
    const planOf = async (statement: string, values: unknown[]) =>
      (await pool.query<{ "QUERY PLAN": string }>(`EXPLAIN ${statement}`, values)).rows.map((row) => row["QUERY PLAN"]).join("\n");

    const cutoff = new Date(NOW.getTime() + 60_000);
    expect(await planOf("DELETE FROM shared.outbox WHERE published_at < $1", [cutoff])).toContain("outbox_published_idx");
    expect(await planOf("SELECT count(*) FROM shared.outbox WHERE subject = $1 AND created_at > $2", ["chance.tenants.Probe.1", cutoff])).toContain("outbox_subject_idx");
  });

  it("is purged by the relay once the retention has passed", async () => {
    await addEvents(2);
    const clock = new TestClock();
    const relay = new OutboxRelay({ store, publisher: new MemoryEventPublisher(), clock, logger, pollMs: 10, retentionMs: 60_000 });
    await relay.runOnce();

    clock.advanceMs(60_001);
    await expect(relay.purgeIfDue()).resolves.toBe(2);
    expect(await count("SELECT 1 FROM shared.outbox")).toBe(0);
  });

  it("takes the invites that expired more than 30 days ago with it, used ones too", async () => {
    await insertTenant(T1, "tenant-one");
    const clock = new TestClock();
    for (const [code, expiresInHours, uses] of [["old", 1, 0], ["used", 1, 1], ["newer", 48, 0]] as const) {
      const invite = newInvite({ id: randomUUID(), code, tenantId: T1, role: "trader", maxUses: 1, expiresInHours, createdBy: "admin", now: clock.now() });
      await store.repositories.invites.insert({ ...invite, uses });
    }
    const relay = new OutboxRelay({ store, publisher: new MemoryEventPublisher(), clock, logger, pollMs: 10 });

    clock.advanceHours(30 * 24 + 2);
    await expect(relay.purgeIfDue()).resolves.toBe(2);
    expect((await pool.query("SELECT code_hash FROM shared.invite_codes")).rows).toEqual([{ code_hash: hashInviteCode("newer") }]);
  });

  it("is drained in order by the relay, which records a failed attempt and marks what it published", async () => {
    // Written in reverse: the claim orders by created_at, not by insertion.
    await store.transaction(async (r) => {
      for (const n of [3, 2, 1]) await r.outbox.add(message(n));
    });
    const publisher = new MemoryEventPublisher();
    const clock = new TestClock();
    const relay = new OutboxRelay({ store, publisher, clock, logger, pollMs: 10 });

    publisher.failNext = 1;
    await expect(relay.runOnce()).resolves.toEqual({ published: 0, failed: true });
    expect((await pool.query("SELECT attempts, last_error FROM shared.outbox WHERE id = $1", [message(1).id])).rows).toEqual([
      { attempts: 1, last_error: "The broker is unavailable" },
    ]);

    await expect(relay.runOnce()).resolves.toEqual({ published: 3, failed: false });
    expect(publisher.published.map((published) => published.messageId)).toEqual([1, 2, 3].map((n) => message(n).id));
    expect(publisher.published[0]?.event).toEqual(message(1).payload);
    const { rows } = await pool.query<{ published_at: Date | null }>("SELECT published_at FROM shared.outbox ORDER BY created_at");
    expect(rows).toEqual([1, 2, 3].map(() => ({ published_at: clock.now() })));
  });
});

describe("identity-sync queue", () => {
  const LEASE = new Date(NOW.getTime() + 60_000);
  const enqueue = (target: string, now = NOW) => store.transaction((r) => r.identitySync.enqueue("member", target, now));
  const rowOf = async (key: string) =>
    (
      await pool.query<{ version: string; due_at: Date; lease_until: Date | null; attempts: number; last_error: string | null }>(
        "SELECT version, due_at, lease_until, attempts, last_error FROM shared.identity_sync WHERE key = $1",
        [key],
      )
    ).rows[0];
  const claimOne = async (leaseUntil = LEASE, now = NOW) => {
    const [item] = await store.claimIdentitySync(1, leaseUntil, now);
    if (item === undefined) throw new Error("nothing was due");
    return item;
  };

  it("gets an item with the change that queued it, or not at all", async () => {
    const deps = depsOver(store);
    const { tenant } = await new CreateTenant(deps, TEST_LIMITS).execute({ name: "Acme", slug: "acme", emailVerified: true, caller: caller("founder") });
    await expect(
      store.transaction(async (r) => {
        await r.identitySync.enqueue("member", "user-1", NOW);
        throw new Error("the work failed");
      }),
    ).rejects.toThrow("the work failed");

    const { rows } = await pool.query("SELECT key, kind, target FROM shared.identity_sync ORDER BY key");
    expect(rows).toEqual([
      { key: "member/founder", kind: "member", target: "founder" },
      { key: `tenant/${tenant.id}`, kind: "tenant", target: tenant.id },
    ]);
  });

  it("gives a queued key a new version, due again, with its attempts reset", async () => {
    await enqueue("user-1");
    await store.failIdentitySync(await claimOne(), "down", new Date(NOW.getTime() + 5000));

    const later = new Date(NOW.getTime() + 10);
    await enqueue("user-1", later);

    // The lease of the failed run was dropped by the failure; a new one would have stayed.
    expect(await rowOf("member/user-1")).toEqual({ version: "2", due_at: later, lease_until: null, attempts: 0, last_error: null });
  });

  it("lease what they claim, and two claims at once take different items", async () => {
    for (const user of ["u-1", "u-2", "u-3", "u-4"]) await enqueue(user);

    const [first, second] = await Promise.all([store.claimIdentitySync(2, LEASE, NOW), store.claimIdentitySync(2, LEASE, NOW)]);

    const claimed = [...(first ?? []), ...(second ?? [])];
    expect(claimed.map((item) => item.key).sort()).toEqual(["member/u-1", "member/u-2", "member/u-3", "member/u-4"]);
    expect(claimed.map((item) => item.leaseToken).sort()).toEqual([1, 2, 3, 4]);
    await expect(store.claimIdentitySync(10, LEASE, NOW)).resolves.toEqual([]);
    // Once the lease is over the items are free again.
    await expect(store.claimIdentitySync(10, new Date(LEASE.getTime() + 60_000), LEASE)).resolves.toHaveLength(4);
  });

  it("finish only the version that was worked on, and free a newer one at once", async () => {
    await enqueue("user-1");
    const claimed = await claimOne();
    expect(claimed).toEqual({ key: "member/user-1", kind: "member", target: "user-1", version: 1, leaseToken: 1, attempts: 0, routine: false });
    await enqueue("user-1");
    expect(await rowOf("member/user-1")).toMatchObject({ version: "2", lease_until: LEASE });

    await store.completeIdentitySync(claimed);
    expect(await rowOf("member/user-1")).toMatchObject({ version: "2", lease_until: null });
    await expect(store.isIdentitySyncPending("member/user-1")).resolves.toBe(true);

    await store.completeIdentitySync(await claimOne());
    await expect(store.isIdentitySyncPending("member/user-1")).resolves.toBe(false);
  });

  it("leave the item to whoever claimed it last: a worker that lost its lease can neither finish nor fail it", async () => {
    await enqueue("user-1");
    const late = await claimOne();
    const current = await claimOne(new Date(LEASE.getTime() + 60_000), LEASE);
    expect([late.leaseToken, current.leaseToken]).toEqual([1, 2]);
    const taken = await rowOf("member/user-1");
    expect(taken).toMatchObject({ version: "1", lease_until: new Date(LEASE.getTime() + 60_000), attempts: 0 });

    await expect(store.failIdentitySync(late, "late", new Date(LEASE.getTime() + 500_000))).resolves.toBe(false);
    await expect(store.completeIdentitySync(late)).resolves.toBe(false);
    expect(await rowOf("member/user-1")).toEqual(taken);

    // Nor can it end the lease when a change came in as well.
    await enqueue("user-1", LEASE);
    await store.failIdentitySync(late, "late", new Date(LEASE.getTime() + 500_000));
    await store.completeIdentitySync(late);
    expect(await rowOf("member/user-1")).toMatchObject({ version: "2", lease_until: new Date(LEASE.getTime() + 60_000), attempts: 0 });

    await expect(store.failIdentitySync(current, "of the old version", LEASE)).resolves.toBe(true);
    expect(await rowOf("member/user-1")).toMatchObject({ version: "2", lease_until: null, attempts: 0 });
  });

  it("say of an item that was finished whether the claim was still the last one, and queue its key once more", async () => {
    await enqueue("user-1");
    const late = await claimOne();
    const current = await claimOne(new Date(LEASE.getTime() + 60_000), LEASE);
    await enqueue("user-1", LEASE);
    await expect(store.completeIdentitySync(current)).resolves.toBe(true);
    await expect(store.completeIdentitySync(await claimOne(LEASE, LEASE))).resolves.toBe(true);
    await expect(store.completeIdentitySync(late)).resolves.toBe(false);
    expect(await rowOf("member/user-1")).toBeUndefined();

    await store.requeueIdentitySync(late, LEASE);
    expect(await rowOf("member/user-1")).toMatchObject({ due_at: LEASE, lease_until: null, attempts: 0 });
  });

  it("put a failed version back for later, and let the failure of an old version only drop the lease", async () => {
    await enqueue("user-1");
    const retryAt = new Date(NOW.getTime() + 5000);

    await store.failIdentitySync(await claimOne(), "provider down", retryAt);
    expect(await rowOf("member/user-1")).toEqual({ version: "1", due_at: retryAt, lease_until: null, attempts: 1, last_error: "provider down" });

    const again = await claimOne(LEASE, retryAt);
    await enqueue("user-1", retryAt);
    await store.failIdentitySync(again, "of the old version", new Date(retryAt.getTime() + 9000));
    expect(await rowOf("member/user-1")).toEqual({ version: "2", due_at: retryAt, lease_until: null, attempts: 0, last_error: null });
  });

  it("never issue a version twice, not even after the key was finished", async () => {
    await enqueue("user-1");
    await store.completeIdentitySync(await claimOne());

    await enqueue("user-1");

    expect(await rowOf("member/user-1")).toMatchObject({ version: "2" });
  });

  it("free a key whose change commits while the worker finishes it, so that the next poll has it", async () => {
    await enqueue("user-1");
    const claimed = await claimOne();
    let commit = (): void => undefined;
    const untilCommit = new Promise<void>((resolve) => (commit = resolve));
    let written = (): void => undefined;
    const untilWritten = new Promise<void>((resolve) => (written = resolve));
    const change = store.transaction(async (r) => {
      await r.identitySync.enqueue("member", "user-1", NOW);
      written();
      await untilCommit;
    });
    await untilWritten;

    const finished = store.completeIdentitySync(claimed);
    await new Promise((resolve) => setTimeout(resolve, 200));
    commit();
    await change;

    await expect(finished).resolves.toBe(true);
    expect(await rowOf("member/user-1")).toMatchObject({ version: "2", lease_until: null });
  });

  it("take every tenant and user once a day, from one of the instances that ask, spread over the time given", async () => {
    const deps = depsOver(store);
    const { tenant } = await acmeWithAdmins(deps, "founder", "user-1", "user-2");
    const { tenant: other } = await new CreateTenant(deps, TEST_LIMITS).execute({ name: "Other", slug: "other", emailVerified: true, caller: caller("founder") });
    // One that has left: its rows are deleted, only the name stays taken. The check must not make its organization again.
    const { tenant: left } = await new CreateTenant(deps, TEST_LIMITS).execute({ name: "Left", slug: "left", emailVerified: true, caller: caller("founder") });
    await pool.query("DELETE FROM shared.memberships WHERE tenant_id = $1", [left.id]);
    await pool.query("DELETE FROM shared.identity_sync WHERE key <> 'member/user-2'");
    const change = await rowOf("member/user-2");
    const now = new Date(NOW.getTime() + 24 * 3_600_000);

    // Through the service's own role, which row-level security binds.
    const answers = await Promise.all([1, 2, 3].map(() => store.queueRoutineChecks(NOW, now, 6 * 3_600_000)));

    expect(answers.sort()).toEqual([0, 0, 4]);
    const { rows } = await pool.query<{ key: string; due_at: Date }>("SELECT key, due_at FROM shared.identity_sync WHERE routine ORDER BY key");
    expect(rows.map(({ key }) => key)).toEqual(["member/founder", "member/user-1", ...[tenant.id, other.id].map((id) => `tenant/${id}`).sort()]);
    const dueAfter = rows.map(({ due_at }) => due_at.getTime() - now.getTime());
    expect(new Set(dueAfter).size).toBe(4);
    expect(Math.min(...dueAfter)).toBeGreaterThanOrEqual(0);
    expect(Math.max(...dueAfter)).toBeLessThanOrEqual(6 * 3_600_000);
    // The change that waited already stays one.
    expect(await rowOf("member/user-2")).toEqual(change);
    await expect(store.isIdentitySyncPending("member/user-2")).resolves.toBe(true);
    await expect(store.isIdentitySyncPending("member/user-1")).resolves.toBe(false);
    // The next day finds the keys that are still queued and adds none.
    await expect(store.queueRoutineChecks(now, new Date(now.getTime() + 24 * 3_600_000), 0)).resolves.toBe(0);
  });

  it("gives the one statement over all memberships longer than every other", async () => {
    await acmeWithAdmins(depsOver(store), "founder");
    await pool.query("DELETE FROM shared.identity_sync");
    const impatient = createPool(database.superuserUrl, 1, 200);
    const holder = await pool.connect();
    try {
      await holder.query("BEGIN; LOCK TABLE shared.identity_sync IN EXCLUSIVE MODE");
      const queued = new PostgresStore(impatient).queueRoutineChecks(NOW, NOW, 0);
      // The server ends the other statements of this pool after 0.2 s, and pg itself after 1.2 s.
      await new Promise((resolve) => setTimeout(resolve, 1500));
      await holder.query("COMMIT");

      await expect(queued).resolves.toBe(2);
      await expect(impatient.query("SELECT pg_sleep(1)")).rejects.toThrow(/statement timeout/);
    } finally {
      holder.release();
      await impatient.end();
    }
  });

  it("lets changes go before the routine checks, and makes a change of a check when one comes in", async () => {
    await acmeWithAdmins(depsOver(store), "founder", "user-1");
    await pool.query("DELETE FROM shared.identity_sync");
    const later = new Date(NOW.getTime() + 60_000);
    await store.queueRoutineChecks(NOW, NOW, 0);

    await enqueue("user-1", later);
    const claimed = await store.claimIdentitySync(10, new Date(later.getTime() + 60_000), later);

    expect(claimed.filter(({ routine }) => !routine).map(({ key }) => key)).toEqual(["member/user-1"]);
    expect(claimed).toHaveLength(3);
    await pool.query("UPDATE shared.identity_sync SET lease_until = NULL");
    await expect(claimOne(new Date(later.getTime() + 60_000), later)).resolves.toMatchObject({ key: "member/user-1", routine: false });
  });

  it("are worked off by the worker until the provider matches the database", async () => {
    const deps = depsOver(store);
    const { tenant } = await new CreateTenant(deps, TEST_LIMITS).execute({ name: "Acme", slug: "acme", emailVerified: true, caller: caller("founder") });
    const identity = new FakeIdentityProvider();
    const worker = new IdentitySyncWorker({ queue: store, reconcile: new ReconcileIdentity({ store, identity }), clock: deps.clock, logger, pollMs: 10 });

    await expect(worker.runOnce()).resolves.toEqual({ claimed: 2, done: 2, failed: 0 });

    expect(identity.roleOf(tenant.id, "founder")).toBe("tenant-admin");
    expect(await count("SELECT 1 FROM shared.identity_sync")).toBe(0);
    await expect(new GetMe(store).execute({ userId: "founder", tokenTenantId: null, tokenRoles: [] })).resolves.toMatchObject({ identityPending: false });
  });
});

describe("the pool's gauges", () => {
  it("follow a real pool of one connection: taken, waited for, idle again", async () => {
    const single = createPool(database.superuserUrl, 1);
    const { registry } = createMetrics({ tenantOf: () => null, version: "test", pool: single });
    const gauges = async () => {
      const samples = parseSamples(await registry.metrics());
      const valueOf = (name: string, state?: string) => samples.find((sample) => sample.name === name && sample.labels["state"] === state)?.value;
      return { total: valueOf("db_pool_connections", "total"), idle: valueOf("db_pool_connections", "idle"), waiting: valueOf("db_pool_waiting_clients") };
    };

    try {
      expect(await gauges()).toEqual({ total: 0, idle: 0, waiting: 0 });

      const held = await single.connect();
      expect(await gauges()).toEqual({ total: 1, idle: 0, waiting: 0 });

      const queued = single.query("SELECT 1");
      expect(await gauges()).toEqual({ total: 1, idle: 0, waiting: 1 });

      held.release();
      await queued;
      expect(await gauges()).toEqual({ total: 1, idle: 1, waiting: 0 });
    } finally {
      await single.end();
    }
  });
});
