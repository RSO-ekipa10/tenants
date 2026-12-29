import pg from "pg";
import type { CloudEvent } from "../../domain/events.js";
import type { InviteCode } from "../../domain/invite.js";
import type { Membership } from "../../domain/membership.js";
import type { Role } from "../../domain/role.js";
import type { Tenant, TenantStatus } from "../../domain/tenant.js";
import { Conflict } from "../../usecases/errors.js";
import type { IdentitySyncClaim, IdentitySyncItem, IdentitySyncKind, OutboxRow, Repositories, Store } from "../../usecases/ports.js";
import { alreadyMember, identitySyncKey, memberNotFound } from "../../usecases/support.js";
import { currentTraceparent } from "../tracing/events.js";
import { inTransaction, withClient } from "./with-client.js";

// The advisory locks of the outbox claim and of creating a tenant. Advisory keys share one space per database; the
// migration lock is 726_001.
export const OUTBOX_RELAY_LOCK_KEY = 726_002;
const CREATIONS_LOCK_KEY = 726_003;

/** What the one statement over all memberships may take; some 100 000 of them need the 5 s that others get. */
const CHECK_ALL_TIMEOUT_MS = 60_000;

/** A pool or one client of a transaction: the repositories run their statements on either. */
type Queryable = Pick<pg.Pool, "query">;

/**
 * Whose memberships and invites a statement may touch. The policies of migrations/006_row_level_security.sql hold it to
 * that: with a forgotten WHERE it finds the rows of this tenant, user or code, and with no scope at all none.
 */
type Scope = { tenant: string } | { user: string } | { code: string } | "platform";

/** Runs statements within a scope, on one connection and inside one transaction. */
type Scoped = <T>(scope: Scope, work: (db: Queryable) => Promise<T>) => Promise<T>;

/** All four settings at once, so nothing of an earlier scope stays; they end with the transaction. */
async function enter(client: Queryable, scope: Scope): Promise<void> {
  const of = (key: string): string => (typeof scope === "object" && key in scope ? String((scope as Record<string, string>)[key]) : "");
  await client.query(
    "SELECT set_config('app.tenant_id', $1, true), set_config('app.user_id', $2, true), set_config('app.invite_code', $3, true), set_config('app.platform', $4, true)",
    [of("tenant"), of("user"), of("code"), scope === "platform" ? "on" : ""],
  );
}

/** For a client whose transaction is open already. */
const scopedOn =
  (client: Queryable): Scoped =>
  async (scope, work) => {
    await enter(client, scope);
    return work(client);
  };

/** A transaction of its own each time: outside one the settings would be gone before the statement they are for. */
const scopedOver =
  (pool: pg.Pool): Scoped =>
  (scope, work) =>
    withClient(pool, (client) => inTransaction(client, () => scopedOn(client)(scope, work)));

const UNIQUE_VIOLATION = "23505";

function isUniqueViolation(error: unknown, constraint?: string): boolean {
  if (typeof error !== "object" || error === null) return false;
  const { code, constraint: violated } = error as { code?: unknown; constraint?: unknown };
  return code === UNIQUE_VIOLATION && (constraint === undefined || violated === constraint);
}

interface TenantRow {
  id: string;
  name: string;
  slug: string;
  status: TenantStatus;
  created_by: string;
  created_at: Date;
  status_version: number;
  suspended_at: Date | null;
  suspended_reason: string | null;
}

interface MembershipRow {
  tenant_id: string;
  user_id: string;
  role: Role;
  joined_at: Date;
  updated_at: Date;
}

interface InviteRow {
  id: string;
  code_hash: string;
  tenant_id: string;
  role: Role;
  max_uses: number;
  uses: number;
  expires_at: Date;
  created_by: string;
  created_at: Date;
}

interface OutboxDbRow {
  id: string;
  aggregate_id: string;
  subject: string;
  type: string;
  payload: CloudEvent<unknown>;
  created_at: Date;
  traceparent: string | null;
  published_at: Date | null;
  attempts: number;
  last_error: string | null;
}

interface IdentitySyncDbRow {
  key: string;
  kind: IdentitySyncKind;
  target: string;
  // bigint: pg hands them over as strings.
  version: string;
  lease_token: string;
  attempts: number;
  routine: boolean;
}

const toIdentitySyncItem = (row: IdentitySyncDbRow): IdentitySyncItem => ({
  key: row.key,
  kind: row.kind,
  target: row.target,
  version: Number(row.version),
  leaseToken: Number(row.lease_token),
  attempts: row.attempts,
  routine: row.routine,
});

const toTenant = (row: TenantRow): Tenant => ({
  id: row.id,
  name: row.name,
  slug: row.slug,
  status: row.status,
  createdBy: row.created_by,
  createdAt: row.created_at,
  statusVersion: row.status_version,
  suspendedAt: row.suspended_at,
  suspendedReason: row.suspended_reason,
});

const toMembership = (row: MembershipRow): Membership => ({
  tenantId: row.tenant_id,
  userId: row.user_id,
  role: row.role,
  joinedAt: row.joined_at,
  updatedAt: row.updated_at,
});

const toInvite = (row: InviteRow): InviteCode => ({
  id: row.id,
  codeHash: row.code_hash,
  tenantId: row.tenant_id,
  role: row.role,
  maxUses: row.max_uses,
  uses: row.uses,
  expiresAt: row.expires_at,
  createdBy: row.created_by,
  createdAt: row.created_at,
});

const toOutboxRow = (row: OutboxDbRow): OutboxRow => ({
  id: row.id,
  aggregateId: row.aggregate_id,
  subject: row.subject,
  type: row.type,
  payload: row.payload,
  createdAt: row.created_at,
  traceparent: row.traceparent,
  publishedAt: row.published_at,
  attempts: row.attempts,
  lastError: row.last_error,
});

/** The first row mapped, or null. */
const first = <Row, T>(rows: Row[], map: (row: Row) => T): T | null => (rows[0] === undefined ? null : map(rows[0]));

// The keyset condition of a page: everything when there is no position, otherwise what comes after it.
const AFTER = (columns: string, keyType: "uuid" | "text", at: number) =>
  `($${at}::timestamptz IS NULL OR (${columns}) > ($${at}::timestamptz, $${at + 1}::${keyType}))`;

function repositoriesOver(db: Queryable, scoped: Scoped): Repositories {
  return {
    tenants: {
      async insert(tenant) {
        try {
          await db.query(
            `INSERT INTO shared.tenants (id, name, slug, status, created_by, created_at, status_version, suspended_at, suspended_reason)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
            [tenant.id, tenant.name, tenant.slug, tenant.status, tenant.createdBy, tenant.createdAt, tenant.statusVersion, tenant.suspendedAt, tenant.suspendedReason],
          );
        } catch (error) {
          if (isUniqueViolation(error, "tenants_slug_key")) throw new Conflict("slug_taken", `The slug "${tenant.slug}" is already taken`);
          throw error;
        }
      },
      async findById(id, options) {
        const lock = options?.lock ? " FOR UPDATE" : "";
        const { rows } = await db.query<TenantRow>(`SELECT * FROM shared.tenants WHERE id = $1${lock}`, [id]);
        return first(rows, toTenant);
      },
      async findBySlug(slug) {
        const { rows } = await db.query<TenantRow>("SELECT * FROM shared.tenants WHERE slug = $1", [slug]);
        return first(rows, toTenant);
      },
      async list(limit, after, status) {
        // The count per row of the page in the same statement; the memberships' primary key starts with tenant_id.
        const { rows } = await scoped("platform", (all) =>
          all.query<TenantRow & { member_count: number }>(
            `SELECT t.*, (SELECT count(*)::int FROM shared.memberships m WHERE m.tenant_id = t.id) AS member_count
               FROM shared.tenants t
              WHERE ($4::text IS NULL OR t.status = $4) AND ${AFTER("t.created_at, t.id", "uuid", 1)}
              ORDER BY t.created_at, t.id
              LIMIT $3`,
            [after?.at ?? null, after?.key ?? null, limit, status],
          ),
        );
        return rows.map((row) => ({ tenant: toTenant(row), memberCount: row.member_count }));
      },
      async updateStatus(tenant) {
        await db.query("UPDATE shared.tenants SET status = $2, status_version = $3, suspended_at = $4, suspended_reason = $5 WHERE id = $1", [
          tenant.id,
          tenant.status,
          tenant.statusVersion,
          tenant.suspendedAt,
          tenant.suspendedReason,
        ]);
      },
      async lockCreations() {
        // A transaction-level advisory lock: released at commit or rollback, also when the connection breaks. One for the
        // whole platform, which a few creations an hour can afford.
        await db.query("SELECT pg_advisory_xact_lock($1)", [CREATIONS_LOCK_KEY]);
      },
      async countCreatedBy(userId) {
        const { rows } = await db.query<{ count: number }>("SELECT count(*)::int AS count FROM shared.tenants WHERE created_by = $1", [userId]);
        return rows[0]?.count ?? 0;
      },
      async nthNewestSince(n, since) {
        const { rows } = await db.query<{ created_at: Date }>("SELECT created_at FROM shared.tenants WHERE created_at > $1 ORDER BY created_at DESC OFFSET $2 LIMIT 1", [since, n - 1]);
        return rows[0]?.created_at ?? null;
      },
    },
    memberships: {
      async find(tenantId, userId) {
        const { rows } = await scoped({ tenant: tenantId }, (own) =>
          own.query<MembershipRow>("SELECT * FROM shared.memberships WHERE tenant_id = $1 AND user_id = $2", [tenantId, userId]),
        );
        return first(rows, toMembership);
      },
      async listByUser(userId, limit, after) {
        // to_jsonb of the joined tenant keeps its columns apart from the membership's.
        const { rows } = await scoped({ user: userId }, (own) =>
          own.query<MembershipRow & { tenant: Omit<TenantRow, "created_at"> & { created_at: string } }>(
            `SELECT m.*, to_jsonb(t) AS tenant
               FROM shared.memberships m JOIN shared.tenants t ON t.id = m.tenant_id
              WHERE m.user_id = $1 AND ${AFTER("m.joined_at, m.tenant_id", "uuid", 2)}
              ORDER BY m.joined_at, m.tenant_id
              LIMIT $4`,
            [userId, after?.at ?? null, after?.key ?? null, limit],
          ),
        );
        return rows.map((row) => ({ membership: toMembership(row), tenant: toTenant({ ...row.tenant, created_at: new Date(row.tenant.created_at) }) }));
      },
      async list(tenantId, limit, after, role) {
        const { rows } = await scoped({ tenant: tenantId }, (own) =>
          own.query<MembershipRow>(
            `SELECT * FROM shared.memberships
              WHERE tenant_id = $1 AND ($5::text IS NULL OR role = $5) AND ${AFTER("joined_at, user_id", "text", 2)}
              ORDER BY joined_at, user_id
              LIMIT $4`,
            [tenantId, after?.at ?? null, after?.key ?? null, limit, role],
          ),
        );
        return rows.map(toMembership);
      },
      async countAdmins(tenantId) {
        // count(*) is a bigint, which pg hands over as a string.
        const { rows } = await scoped({ tenant: tenantId }, (own) =>
          own.query<{ admins: string }>("SELECT count(*) AS admins FROM shared.memberships WHERE tenant_id = $1 AND role = 'tenant-admin'", [tenantId]),
        );
        return Number(rows[0]?.admins ?? 0);
      },
      async insert({ tenantId, userId, role, joinedAt, updatedAt }) {
        try {
          await scoped({ tenant: tenantId }, (own) =>
            own.query("INSERT INTO shared.memberships (tenant_id, user_id, role, joined_at, updated_at) VALUES ($1, $2, $3, $4, $5)", [tenantId, userId, role, joinedAt, updatedAt]),
          );
        } catch (error) {
          // The primary key (tenant_id, user_id): one membership per user and tenant.
          if (isUniqueViolation(error)) throw alreadyMember();
          throw error;
        }
      },
      async updateRole(tenantId, userId, role, now) {
        const { rows } = await scoped({ tenant: tenantId }, (own) =>
          own.query<MembershipRow>("UPDATE shared.memberships SET role = $3, updated_at = $4 WHERE tenant_id = $1 AND user_id = $2 RETURNING *", [tenantId, userId, role, now]),
        );
        const updated = first(rows, toMembership);
        if (updated === null) throw memberNotFound();
        return updated;
      },
    },
    invites: {
      async insert(invite) {
        await scoped({ tenant: invite.tenantId }, (own) =>
          own.query(
            `INSERT INTO shared.invite_codes (id, code_hash, tenant_id, role, max_uses, uses, expires_at, created_by, created_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
            [invite.id, invite.codeHash, invite.tenantId, invite.role, invite.maxUses, invite.uses, invite.expiresAt, invite.createdBy, invite.createdAt],
          ),
        );
      },
      async findByHash(codeHash, options) {
        // FOR UPDATE: a second transaction locking the same invite waits for this one to end.
        const lock = options?.lock ? " FOR UPDATE" : "";
        const { rows } = await scoped({ code: codeHash }, (own) => own.query<InviteRow>(`SELECT * FROM shared.invite_codes WHERE code_hash = $1${lock}`, [codeHash]));
        return first(rows, toInvite);
      },
      async incrementUses(codeHash) {
        // invite_codes_uses_range refuses a use beyond max_uses.
        await scoped({ code: codeHash }, (own) => own.query("UPDATE shared.invite_codes SET uses = uses + 1 WHERE code_hash = $1", [codeHash]));
      },
      async listOpen(tenantId, now, limit, after) {
        const { rows } = await scoped({ tenant: tenantId }, (own) =>
          own.query<InviteRow>(
            `SELECT * FROM shared.invite_codes
              WHERE tenant_id = $1 AND uses < max_uses AND expires_at > $2 AND ${AFTER("created_at, id", "uuid", 3)}
              ORDER BY created_at, id
              LIMIT $5`,
            [tenantId, now, after?.at ?? null, after?.key ?? null, limit],
          ),
        );
        return rows.map(toInvite);
      },
      async nthNewestSince(tenantId, n, since) {
        const { rows } = await scoped({ tenant: tenantId }, (own) =>
          own.query<{ created_at: Date }>(
            "SELECT created_at FROM shared.invite_codes WHERE tenant_id = $1 AND created_at > $2 ORDER BY created_at DESC OFFSET $3 LIMIT 1",
            [tenantId, since, n - 1],
          ),
        );
        return rows[0]?.created_at ?? null;
      },
      async revoke(tenantId, id) {
        await scoped({ tenant: tenantId }, (own) => own.query("DELETE FROM shared.invite_codes WHERE tenant_id = $1 AND id = $2", [tenantId, id]));
      },
      async revokeAdminInvitesOf(tenantId, createdBy, now) {
        await scoped({ tenant: tenantId }, (own) =>
          own.query(
            `DELETE FROM shared.invite_codes
              WHERE tenant_id = $1 AND created_by = $2 AND role = 'tenant-admin' AND uses < max_uses AND expires_at > $3`,
            [tenantId, createdBy, now],
          ),
        );
      },
      async purgeExpired(olderThan) {
        // No index on expires_at: with this purge the table holds the codes of two months at most. No row refers to one.
        const { rowCount } = await scoped("platform", (all) => all.query("DELETE FROM shared.invite_codes WHERE expires_at < $1", [olderThan]));
        return rowCount ?? 0;
      },
    },
    outbox: {
      async add(message) {
        await db.query(
          "INSERT INTO shared.outbox (id, aggregate_id, subject, type, payload, created_at, traceparent) VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7)",
          [message.id, message.aggregateId, message.subject, message.type, JSON.stringify(message.payload), message.createdAt, currentTraceparent()],
        );
      },
      async claimBatch(limit) {
        // One relay at a time, or two replicas (a rolling update runs two) publish batches side by side and a tenant's
        // events can arrive out of order. The lock ends with the transaction, also when the connection breaks, so a
        // crashed relay cannot keep it; outside a transaction it would end at once.
        const { rows: lock } = await db.query<{ held: boolean }>("SELECT pg_try_advisory_xact_lock($1) AS held", [OUTBOX_RELAY_LOCK_KEY]);
        if (lock[0]?.held !== true) return [];
        // SKIP LOCKED as well: a row that a transaction outside the relay holds is passed over instead of waited for.
        const { rows } = await db.query<OutboxDbRow>(
          `SELECT * FROM shared.outbox
            WHERE published_at IS NULL
            ORDER BY created_at, id
            LIMIT $1
            FOR UPDATE SKIP LOCKED`,
          [limit],
        );
        return rows.map(toOutboxRow);
      },
      async markPublished(id, at) {
        await db.query("UPDATE shared.outbox SET published_at = $2 WHERE id = $1", [id, at]);
      },
      async markFailed(id, error) {
        await db.query("UPDATE shared.outbox SET attempts = attempts + 1, last_error = $2 WHERE id = $1", [id, error]);
      },
      async nthNewestSince(subject, n, since) {
        const { rows } = await db.query<{ created_at: Date }>(
          "SELECT created_at FROM shared.outbox WHERE subject = $1 AND created_at > $2 ORDER BY created_at DESC OFFSET $3 LIMIT 1",
          [subject, since, n - 1],
        );
        return rows[0]?.created_at ?? null;
      },
      async oldestWaiting() {
        const { rows } = await db.query<{ oldest: Date | null }>("SELECT min(created_at) AS oldest FROM shared.outbox WHERE published_at IS NULL");
        return rows[0]?.oldest ?? null;
      },
      async purgePublished(olderThan) {
        const { rowCount } = await db.query("DELETE FROM shared.outbox WHERE published_at < $1", [olderThan]);
        return rowCount ?? 0;
      },
    },
    identitySync: {
      async enqueue(kind, target, now) {
        // A queued key gets a new version and is due again; lease_until is left alone, so a run in progress keeps the
        // key to itself. EXCLUDED.version is the value the insert already drew from the sequence (a second nextval
        // would skip one with every update). Two enqueues at once may store their numbers out of order; that is fine,
        // since a version is only ever compared for equality and no number is drawn twice.
        await db.query(
          `INSERT INTO shared.identity_sync (key, kind, target, due_at, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $4, $4)
           ON CONFLICT (key) DO UPDATE
             SET version = EXCLUDED.version,
                 due_at = EXCLUDED.due_at,
                 attempts = 0,
                 last_error = NULL,
                 routine = false,
                 updated_at = EXCLUDED.updated_at`,
          [identitySyncKey(kind, target), kind, target, now],
        );
      },
    },
  };
}

export class PostgresStore implements Store {
  readonly repositories: Repositories;

  constructor(private readonly pool: pg.Pool) {
    this.repositories = repositoriesOver(pool, scopedOver(pool));
  }

  transaction<T>(work: (repositories: Repositories) => Promise<T>): Promise<T> {
    return withClient(this.pool, (client) => inTransaction(client, () => work(repositoriesOver(client, scopedOn(client)))));
  }

  async ping(): Promise<void> {
    await this.pool.query("SELECT 1");
  }

  async claimIdentitySync(limit: number, leaseUntil: Date, now: Date): Promise<IdentitySyncItem[]> {
    // SKIP LOCKED in the subquery: two workers claiming at once take different rows instead of waiting for each other.
    // A trigger puts the new lease token into the row (migrations/008_identity_sync_fencing.sql).
    const { rows } = await this.pool.query<IdentitySyncDbRow>(
      `UPDATE shared.identity_sync
          SET lease_until = $3
        WHERE key IN (SELECT key FROM shared.identity_sync
                       WHERE due_at <= $2 AND (lease_until IS NULL OR lease_until <= $2)
                       ORDER BY routine, due_at, key
                       LIMIT $1
                       FOR UPDATE SKIP LOCKED)
       RETURNING key, kind, target, version, lease_token, attempts, routine`,
      [limit, now, leaseUntil],
    );
    return rows.map(toIdentitySyncItem);
  }

  async completeIdentitySync({ key, version, leaseToken }: IdentitySyncClaim): Promise<boolean> {
    // The row goes only with the version that was worked on. A newer version stays and loses the lease, so the next
    // poll takes it at once rather than after the lease. Two statements: the first may have waited for a change that was
    // about to commit, and in one statement the second part would still see the row as it was before that change.
    const finished = await this.pool.query("DELETE FROM shared.identity_sync WHERE key = $1 AND lease_token = $3 AND version = $2", [key, version, leaseToken]);
    if (finished.rowCount) return true;
    const released = await this.pool.query("UPDATE shared.identity_sync SET lease_until = NULL WHERE key = $1 AND lease_token = $2", [key, leaseToken]);
    return (released.rowCount ?? 0) > 0;
  }

  async failIdentitySync({ key, version, leaseToken }: IdentitySyncClaim, error: string, retryAt: Date): Promise<boolean> {
    const { rowCount } = await this.pool.query(
      `UPDATE shared.identity_sync
          SET attempts = CASE WHEN version = $2 THEN attempts + 1 ELSE attempts END,
              last_error = CASE WHEN version = $2 THEN $3::text ELSE last_error END,
              due_at = CASE WHEN version = $2 THEN $4::timestamptz ELSE due_at END,
              lease_until = NULL
        WHERE key = $1 AND lease_token = $5`,
      [key, version, error, retryAt, leaseToken],
    );
    return (rowCount ?? 0) > 0;
  }

  requeueIdentitySync({ kind, target }: Pick<IdentitySyncItem, "kind" | "target">, now: Date): Promise<void> {
    return this.repositories.identitySync.enqueue(kind, target, now);
  }

  async isIdentitySyncPending(key: string): Promise<boolean> {
    const { rowCount } = await this.pool.query("SELECT 1 FROM shared.identity_sync WHERE key = $1 AND NOT routine", [key]);
    return (rowCount ?? 0) > 0;
  }

  async queueRoutineChecks(since: Date, now: Date, spreadMs: number): Promise<number> {
    // The row of identity_checks is the lock: a second instance does not wait for the first, and later finds it moved on.
    const queueAll = {
      text: `WITH due AS (SELECT single FROM shared.identity_checks WHERE queued_at <= $1 FOR UPDATE SKIP LOCKED),
                  turn AS (UPDATE shared.identity_checks c SET queued_at = $2 FROM due WHERE c.single = due.single RETURNING c.queued_at),
                  everything AS (SELECT DISTINCT 'tenant' AS kind, tenant_id::text AS target FROM shared.memberships
                                 UNION ALL SELECT DISTINCT 'member', user_id FROM shared.memberships)
             INSERT INTO shared.identity_sync (key, kind, target, due_at, created_at, updated_at, routine)
             SELECT kind || '/' || target, kind, target, turn.queued_at + random() * $3::integer * interval '1 millisecond', turn.queued_at, turn.queued_at, true
               FROM turn, everything
             ON CONFLICT (key) DO NOTHING`,
      values: [since, now, spreadMs],
      // Read by pg for a single query as well, which its types do not say.
      query_timeout: CHECK_ALL_TIMEOUT_MS + 1000,
    };
    const { rowCount } = await scopedOver(this.pool)("platform", async (all) => {
      await all.query("SELECT set_config('statement_timeout', $1, true)", [String(CHECK_ALL_TIMEOUT_MS)]);
      return all.query(queueAll);
    });
    return rowCount ?? 0;
  }
}

/**
 * A connection that cannot be had within 3 s fails the request instead of queueing it forever, and so does a statement
 * after `statementTimeoutMs`, waits for a row lock included. The server ends it, and pg itself a second later when the
 * server says nothing at all (it hangs, or the network to it is gone). A transaction nobody goes on with ends too, but
 * not before the relay's wait for the broker inside one is over. So nothing holds one of the few connections for good.
 */
export function createPool(connectionString: string, max: number, statementTimeoutMs = 5000): pg.Pool {
  const pool = new pg.Pool({
    connectionString,
    max,
    connectionTimeoutMillis: 3000,
    idleTimeoutMillis: 30_000,
    statement_timeout: statementTimeoutMs,
    query_timeout: statementTimeoutMs + 1000,
    idle_in_transaction_session_timeout: Math.max(10_000, 2 * statementTimeoutMs),
  });
  return neverWithoutListener(pool);
}

/**
 * The pool stops listening to a client as it hands it out, and withClient begins a moment later. PostgreSQL can end a new
 * connection right between the two, and an error nobody listens to ends the process. The next statement fails anyway.
 */
function neverWithoutListener(pool: pg.Pool): pg.Pool {
  return pool.on("connect", (client) => void client.on("error", () => undefined));
}

/** One connection without those limits: a migration, or the wait for another instance's, may take longer. */
export const createMigrationPool = (connectionString: string): pg.Pool => neverWithoutListener(new pg.Pool({ connectionString, max: 1, connectionTimeoutMillis: 3000 }));
