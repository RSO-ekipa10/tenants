import { isInviteOpen } from "../../domain/invite.js";
import type { InviteCode } from "../../domain/invite.js";
import type { Membership } from "../../domain/membership.js";
import type { Tenant } from "../../domain/tenant.js";
import { Conflict, NotFound } from "../../usecases/errors.js";
import type { IdentitySyncClaim, IdentitySyncItem, Keyset, OutboxRow, Repositories, Store } from "../../usecases/ports.js";
import { alreadyMember, identitySyncKey, memberNotFound } from "../../usecases/support.js";
import { currentTraceparent } from "../tracing/events.js";

/** A row of the identity-sync queue, as the table holds it. */
export interface IdentitySyncRow extends Omit<IdentitySyncItem, "leaseToken"> {
  dueAt: Date;
  leaseUntil: Date | null;
  /** Null until the first claim. */
  leaseToken: number | null;
  lastError: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface StoreState {
  tenants: Tenant[];
  memberships: Membership[];
  invites: InviteCode[];
  outbox: OutboxRow[];
  identitySync: IdentitySyncRow[];
}

const emptyState = (): StoreState => ({ tenants: [], memberships: [], invites: [], outbox: [], identitySync: [] });

const compare = (a: Keyset, b: Keyset): number => a.at.getTime() - b.at.getTime() || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);

/** What a keyset query returns: the rows after the position, in order, at most `limit`. */
function pageOf<T>(rows: readonly T[], positionOf: (row: T) => Keyset, after: Keyset | null, limit: number): T[] {
  return rows
    .filter((row) => after === null || compare(positionOf(row), after) > 0)
    .sort((a, b) => compare(positionOf(a), positionOf(b)))
    .slice(0, limit);
}

/** Drops the other rows in place; returns how many went. */
function keepOnly<T>(rows: T[], keep: (row: T) => boolean): number {
  const before = rows.length;
  rows.splice(0, before, ...rows.filter(keep));
  return before - rows.length;
}

/** How many of the rows were made after `since`, and when the oldest of them was. */
function madeSince(since: Date, rows: readonly { createdAt: Date }[]): { count: number; oldest: Date | null } {
  const times = rows.map((row) => row.createdAt.getTime()).filter((time) => time > since.getTime());
  return { count: times.length, oldest: times.length === 0 ? null : new Date(Math.min(...times)) };
}

const done = <T>(value: T): Promise<T> => Promise.resolve(value);

const membersOf = (state: StoreState, tenantId: string): Membership[] => state.memberships.filter((m) => m.tenantId === tenantId);

/** Like an UPDATE ... WHERE id = $1: an unknown id changes nothing. */
function updateOutboxRow(state: StoreState, id: string, change: (row: OutboxRow) => Partial<OutboxRow>): void {
  const index = state.outbox.findIndex((row) => row.id === id);
  const row = state.outbox[index];
  if (row) state.outbox[index] = { ...row, ...change(row) };
}

/**
 * Repositories over whatever state the getter returns: the committed one, or a transaction's draft. Transactions run
 * one at a time here, so the lock options have nothing to do. `nextVersion` is the queue's sequence: like a database
 * sequence it lives outside the transactions, so a rolled-back enqueue still uses its number up.
 */
function repositoriesOver(state: () => StoreState, nextVersion: () => number): Repositories {
  return {
    tenants: {
      insert(tenant) {
        if (state().tenants.some((existing) => existing.slug === tenant.slug)) {
          return Promise.reject(new Conflict("slug_taken", `The slug "${tenant.slug}" is already taken`));
        }
        state().tenants.push(tenant);
        return done(undefined);
      },
      findById: (id) => done(state().tenants.find((tenant) => tenant.id === id) ?? null),
      findBySlug: (slug) => done(state().tenants.find((tenant) => tenant.slug === slug) ?? null),
      list(limit, after, status) {
        const { tenants, memberships } = state();
        const rows = tenants.filter((tenant) => status === null || tenant.status === status);
        return done(
          pageOf(rows, (tenant) => ({ at: tenant.createdAt, key: tenant.id }), after, limit).map((tenant) => ({
            tenant,
            memberCount: memberships.filter((membership) => membership.tenantId === tenant.id).length,
          })),
        );
      },
      updateStatus(tenant) {
        const rows = state().tenants;
        const index = rows.findIndex((row) => row.id === tenant.id);
        if (index >= 0) rows[index] = tenant;
        return done(undefined);
      },
      // Transactions run one at a time here, which is the lock already.
      lockCreator: () => done(undefined),
      countCreatedBy: (userId) => done(state().tenants.filter((tenant) => tenant.createdBy === userId).length),
      countCreatedSince: (since) => done(madeSince(since, state().tenants)),
    },
    memberships: {
      find: (tenantId, userId) => done(state().memberships.find((m) => m.tenantId === tenantId && m.userId === userId) ?? null),
      listByUser(userId, limit, after) {
        const { memberships, tenants } = state();
        const rows = memberships
          .filter((membership) => membership.userId === userId)
          .flatMap((membership) => {
            const tenant = tenants.find((candidate) => candidate.id === membership.tenantId);
            return tenant ? [{ membership, tenant }] : [];
          });
        return done(pageOf(rows, (row) => ({ at: row.membership.joinedAt, key: row.tenant.id }), after, limit));
      },
      list: (tenantId, limit, after, role) =>
        done(
          pageOf(
            membersOf(state(), tenantId).filter((member) => role === null || member.role === role),
            (member) => ({ at: member.joinedAt, key: member.userId }),
            after,
            limit,
          ),
        ),
      countAdmins: (tenantId) => done(membersOf(state(), tenantId).filter((member) => member.role === "tenant-admin").length),
      insert(membership) {
        // The primary key (tenant, user) of the table.
        const taken = state().memberships.some((m) => m.tenantId === membership.tenantId && m.userId === membership.userId);
        if (taken) return Promise.reject(alreadyMember());
        state().memberships.push(membership);
        return done(undefined);
      },
      updateRole(tenantId, userId, role, now) {
        const rows = state().memberships;
        const index = rows.findIndex((m) => m.tenantId === tenantId && m.userId === userId);
        const current = rows[index];
        if (!current) return Promise.reject(memberNotFound());
        const updated = { ...current, role, updatedAt: now };
        rows[index] = updated;
        return done(updated);
      },
    },
    invites: {
      insert(invite) {
        if (state().invites.some((existing) => existing.codeHash === invite.codeHash)) {
          return Promise.reject(new Conflict("invite_exists", "The invite code already exists"));
        }
        state().invites.push(invite);
        return done(undefined);
      },
      findByHash: (codeHash) => done(state().invites.find((invite) => invite.codeHash === codeHash) ?? null),
      incrementUses(codeHash) {
        const rows = state().invites;
        const index = rows.findIndex((invite) => invite.codeHash === codeHash);
        const invite = rows[index];
        if (!invite) return Promise.reject(new NotFound("invite_not_found", "Invite not found"));
        // As the check constraint uses <= max_uses would in the database.
        if (invite.uses >= invite.maxUses) return Promise.reject(new Error("invite uses would exceed max_uses"));
        rows[index] = { ...invite, uses: invite.uses + 1 };
        return done(undefined);
      },
      listOpen: (tenantId, now, limit, after) =>
        done(
          pageOf(
            state().invites.filter((invite) => invite.tenantId === tenantId && isInviteOpen(invite, now)),
            (invite) => ({ at: invite.createdAt, key: invite.id }),
            after,
            limit,
          ),
        ),
      countSince: (tenantId, since) => done(madeSince(since, state().invites.filter((invite) => invite.tenantId === tenantId))),
      revoke(tenantId, id) {
        keepOnly(state().invites, (invite) => invite.tenantId !== tenantId || invite.id !== id);
        return done(undefined);
      },
      revokeAdminInvitesOf(tenantId, createdBy, now) {
        keepOnly(
          state().invites,
          (invite) => invite.tenantId !== tenantId || invite.createdBy !== createdBy || invite.role !== "tenant-admin" || !isInviteOpen(invite, now),
        );
        return done(undefined);
      },
      purgeExpired: (olderThan) => done(keepOnly(state().invites, (invite) => invite.expiresAt >= olderThan)),
    },
    outbox: {
      add(message) {
        state().outbox.push({ ...message, traceparent: currentTraceparent(), publishedAt: null, attempts: 0, lastError: null });
        return done(undefined);
      },
      claimBatch(limit) {
        const unpublished = state().outbox.filter((row) => row.publishedAt === null);
        // Copies: the relay must see a row as it was claimed, not as it changes afterwards.
        return done(pageOf(unpublished, (row) => ({ at: row.createdAt, key: row.id }), null, limit).map((row) => ({ ...row })));
      },
      markPublished(id, at) {
        updateOutboxRow(state(), id, () => ({ publishedAt: at }));
        return done(undefined);
      },
      markFailed(id, error) {
        updateOutboxRow(state(), id, (row) => ({ attempts: row.attempts + 1, lastError: error }));
        return done(undefined);
      },
      countSince: (subject, since) => done(madeSince(since, state().outbox.filter((row) => row.subject === subject))),
      oldestWaiting() {
        const times = state()
          .outbox.filter((row) => row.publishedAt === null)
          .map((row) => row.createdAt.getTime());
        return done(times.length === 0 ? null : new Date(Math.min(...times)));
      },
      purgePublished: (olderThan) => done(keepOnly(state().outbox, (row) => row.publishedAt === null || row.publishedAt >= olderThan)),
    },
    identitySync: {
      enqueue(kind, target, now) {
        const key = identitySyncKey(kind, target);
        const rows = state().identitySync;
        const index = rows.findIndex((row) => row.key === key);
        const fresh = { version: nextVersion(), dueAt: now, attempts: 0, lastError: null, routine: false, updatedAt: now };
        const current = rows[index];
        // The lease of a queued row stays: the new version waits for the work in progress.
        if (current) rows[index] = { ...current, ...fresh };
        else rows.push({ key, kind, target, ...fresh, leaseUntil: null, leaseToken: null, createdAt: now });
        return done(undefined);
      },
    },
  };
}

/** The claim's own row, as long as nobody has claimed it since. */
const claimedAs =
  ({ key, leaseToken }: IdentitySyncClaim) =>
  (row: IdentitySyncRow): boolean =>
    row.key === key && row.leaseToken === leaseToken;

/** The store of the unit tests and of local runs without a database. */
export class MemoryStore implements Store {
  private state = emptyState();
  private lastVersion = 0;
  private lastLeaseToken = 0;
  private checksQueuedAt: Date | null = null;
  private readonly nextVersion = (): number => (this.lastVersion += 1);
  // One transaction or queue call at a time; a transaction works on a copy that replaces the state only when it
  // succeeds, so a queue call in between would otherwise be overwritten by its commit.
  private tail: Promise<unknown> = Promise.resolve();
  readonly repositories: Repositories = repositoriesOver(() => this.state, this.nextVersion);

  transaction<T>(work: (repositories: Repositories) => Promise<T>): Promise<T> {
    return this.inTurn(async () => {
      const draft = structuredClone(this.state);
      const result = await work(repositoriesOver(() => draft, this.nextVersion));
      this.state = draft;
      return result;
    });
  }

  claimIdentitySync(limit: number, leaseUntil: Date, now: Date): Promise<IdentitySyncItem[]> {
    return this.inTurn(() => {
      const claimable = this.state.identitySync
        .filter((row) => row.dueAt <= now && (row.leaseUntil === null || row.leaseUntil <= now))
        .sort((a, b) => Number(a.routine) - Number(b.routine) || a.dueAt.getTime() - b.dueAt.getTime() || a.key.localeCompare(b.key))
        .slice(0, limit);
      return claimable.map((row) => {
        const leaseToken = (this.lastLeaseToken += 1);
        Object.assign(row, { leaseUntil, leaseToken });
        const { key, kind, target, version, attempts, routine } = row;
        return { key, kind, target, version, leaseToken, attempts, routine };
      });
    });
  }

  completeIdentitySync(claim: IdentitySyncClaim): Promise<boolean> {
    return this.inTurn(() => {
      const rows = this.state.identitySync;
      const row = rows.find(claimedAs(claim));
      if (!row) return false;
      if (row.version === claim.version) rows.splice(rows.indexOf(row), 1);
      else row.leaseUntil = null;
      return true;
    });
  }

  requeueIdentitySync({ kind, target }: Pick<IdentitySyncItem, "kind" | "target">, now: Date): Promise<void> {
    return this.transaction((repositories) => repositories.identitySync.enqueue(kind, target, now));
  }

  failIdentitySync(claim: IdentitySyncClaim, error: string, retryAt: Date): Promise<boolean> {
    return this.inTurn(() => {
      const row = this.state.identitySync.find(claimedAs(claim));
      if (!row) return false;
      row.leaseUntil = null;
      if (row.version !== claim.version) return true;
      row.attempts += 1;
      row.lastError = error;
      row.dueAt = retryAt;
      return true;
    });
  }

  isIdentitySyncPending(key: string): Promise<boolean> {
    return this.inTurn(() => this.state.identitySync.some((row) => row.key === key && !row.routine));
  }

  queueRoutineChecks(since: Date, now: Date, spreadMs: number): Promise<number> {
    return this.inTurn(() => {
      if (this.checksQueuedAt !== null && this.checksQueuedAt > since) return 0;
      this.checksQueuedAt = now;
      const { memberships, identitySync } = this.state;
      const everything = [
        ...[...new Set(memberships.map(({ tenantId }) => tenantId))].map((tenantId) => ({ kind: "tenant" as const, target: tenantId })),
        ...[...new Set(memberships.map(({ userId }) => userId))].map((userId) => ({ kind: "member" as const, target: userId })),
      ];
      const missing = everything
        .map((item) => ({ ...item, key: identitySyncKey(item.kind, item.target) }))
        .filter(({ key }) => !identitySync.some((row) => row.key === key));
      for (const item of missing) {
        const dueAt = new Date(now.getTime() + Math.random() * spreadMs);
        const unclaimed = { leaseUntil: null, leaseToken: null, attempts: 0, lastError: null };
        identitySync.push({ ...item, ...unclaimed, version: this.nextVersion(), dueAt, routine: true, createdAt: now, updatedAt: now });
      }
      return missing.length;
    });
  }

  /** Runs after everything queued before it. */
  private inTurn<T>(work: () => T | Promise<T>): Promise<T> {
    const run = this.tail.then(work);
    this.tail = run.catch(() => undefined);
    return run;
  }

  ping(): Promise<void> {
    return done(undefined);
  }

  /** A deep copy of everything stored, for the assertions of tests. */
  snapshot(): StoreState {
    return structuredClone(this.state);
  }
}
