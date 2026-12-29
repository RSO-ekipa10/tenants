import { IdentityProviderRejected, IdentityProviderUnavailable, IdentityUserGone } from "./errors.js";
import type { IdentityProvider, IdentitySyncItem, Keyset, Store, UserOrganization } from "./ports.js";

export interface ReconcileDeps {
  store: Store;
  identity: IdentityProvider;
}

/** Memberships read at a time while one user is reconciled. */
const PAGE_SIZE = 50;

/**
 * Makes the identity provider match the database for one queued item (ADR-054). It reads the rows as they are now, not
 * as they were when the item was queued, and calls only idempotent provider methods: running an item twice, or an old
 * item after a newer change, comes out right. Two runs for one key at the same time would not (the one that read the
 * older rows could write last); the queue's lease keeps them apart, and a worker that outlived its lease queues the
 * key again.
 *
 * - tenant: when the tenant has a member, its organization exists, enabled, with the tenant's name and status and the
 *   groups "tenant-admin" and "trader". One without members has left, and its organization was deleted by hand.
 * - member: for each membership of the user, that tenant's organization is there, and the user is a member of it and in
 *   exactly the group of the membership's role (token contract v2: tenant roles are organization groups, not realm roles). A user
 *   without memberships needs nothing. An organization that fails holds up none of the others: a role taken away in one
 *   of them must not stay in the tokens because of it.
 *
 * A provider failure (IdentityProviderUnavailable, IdentityProviderRejected) is thrown as it is, of several the one that
 * may pass soonest; the worker decides when to try again.
 */
export class ReconcileIdentity {
  constructor(private readonly deps: ReconcileDeps) {}

  async execute(item: Pick<IdentitySyncItem, "kind" | "target">): Promise<void> {
    const { store, identity } = this.deps;
    if (item.kind === "tenant") {
      const { tenants, memberships } = store.repositories;
      const tenant = await tenants.findById(item.target);
      if (tenant === null) return;
      const [member] = await memberships.list(tenant.id, 1, null, null);
      if (member !== undefined) await identity.ensureOrganization(tenant.id, tenant.name, tenant.status);
      return;
    }

    const failures: unknown[] = [];
    let after: Keyset | null = null;
    for (;;) {
      const page = await store.repositories.memberships.listByUser(item.target, PAGE_SIZE, after);
      for (const organization of page) {
        try {
          await this.putMember(organization);
        } catch (error) {
          // An account that is gone is gone from all of them.
          if (error instanceof IdentityUserGone) throw error;
          failures.push(error);
        }
      }
      const last = page.at(-1);
      if (page.length < PAGE_SIZE || last === undefined) break;
      after = { at: last.membership.joinedAt, key: last.tenant.id };
    }
    if (failures.length === 0) return;
    const first = (kind: typeof IdentityProviderUnavailable | typeof IdentityProviderRejected) => failures.find((error) => error instanceof kind);
    throw first(IdentityProviderUnavailable) ?? first(IdentityProviderRejected) ?? failures[0];
  }

  /** One organization: the calls for it never touch the groups of another. */
  private async putMember({ membership, tenant }: UserOrganization): Promise<void> {
    const { identity } = this.deps;
    // The status is left to the tenant's own item, which another instance may be working on: the one read here can be
    // older, and would mark a suspended organization active again.
    await identity.createOrganizationIfMissing(tenant.id, tenant.name, tenant.status);
    await identity.addMember(tenant.id, membership.userId);
    await identity.setRole(tenant.id, membership.userId, membership.role);
  }
}
