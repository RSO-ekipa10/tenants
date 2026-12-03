import type { InviteCode } from "../../domain/invite.js";
import type { Membership } from "../../domain/membership.js";
import type { Tenant } from "../../domain/tenant.js";
import { Conflict, NotFound } from "../../usecases/errors.js";
import type { Keyset, OutboxRow, Repositories, Store } from "../../usecases/ports.js";
import { alreadyMember, memberNotFound } from "../../usecases/support.js";

export interface StoreState {
  tenants: Tenant[];
  memberships: Membership[];
  invites: InviteCode[];
  outbox: OutboxRow[];
}

const emptyState = (): StoreState => ({ tenants: [], memberships: [], invites: [], outbox: [] });

const compare = (a: Keyset, b: Keyset): number => a.at.getTime() - b.at.getTime() || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);

/** What a keyset query returns: the rows after the position, in order, at most `limit`. */
function pageOf<T>(rows: readonly T[], positionOf: (row: T) => Keyset, after: Keyset | null, limit: number): T[] {
  return rows
    .filter((row) => after === null || compare(positionOf(row), after) > 0)
    .sort((a, b) => compare(positionOf(a), positionOf(b)))
    .slice(0, limit);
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
 * one at a time here, so the lock options have nothing to do.
 */
function repositoriesOver(state: () => StoreState): Repositories {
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
      list: (limit, after) => done(pageOf(state().tenants, (tenant) => ({ at: tenant.createdAt, key: tenant.id }), after, limit)),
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
      list: (tenantId, limit, after) =>
        done(pageOf(membersOf(state(), tenantId), (member) => ({ at: member.joinedAt, key: member.userId }), after, limit)),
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
    },
    outbox: {
      add(message) {
        state().outbox.push({ ...message, publishedAt: null, attempts: 0, lastError: null });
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
    },
  };
}

/** The store of the unit tests and of local runs without a database. */
export class MemoryStore implements Store {
  private state = emptyState();
  // One transaction at a time, each on a copy that replaces the state only when the work succeeds.
  private tail: Promise<unknown> = Promise.resolve();
  readonly repositories: Repositories = repositoriesOver(() => this.state);

  transaction<T>(work: (repositories: Repositories) => Promise<T>): Promise<T> {
    const run = this.tail.then(async () => {
      const draft = structuredClone(this.state);
      const result = await work(repositoriesOver(() => draft));
      this.state = draft;
      return result;
    });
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
