import type { Tenant } from "../domain/tenant.js";
import type { IdentityProvider, IdentitySyncItem, Keyset, Store } from "./ports.js";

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
 * older rows could write last); the queue's lease keeps them apart.
 *
 * - tenant: when the tenant exists, so does its organization, with the groups "tenant-admin" and "trader".
 * - member: for each membership of the user, the user is a member of that tenant's organization and in exactly the
 *   group of the membership's role (token contract v2: tenant roles are organization groups, not realm roles). A user
 *   without memberships needs nothing.
 *
 * A provider failure (IdentityProviderUnavailable, IdentityProviderRejected) is thrown as it is; the worker decides
 * when to try again.
 */
const isEnabled = (tenant: Pick<Tenant, "status">): boolean => tenant.status === "active";

export class ReconcileIdentity {
  constructor(private readonly deps: ReconcileDeps) {}

  async execute(item: Pick<IdentitySyncItem, "kind" | "target">): Promise<void> {
    const { store, identity } = this.deps;
    if (item.kind === "tenant") {
      const tenant = await store.repositories.tenants.findById(item.target);
      if (tenant) await identity.ensureOrganization(tenant.id, tenant.name, isEnabled(tenant));
      return;
    }

    let after: Keyset | null = null;
    for (;;) {
      const page = await store.repositories.memberships.listByUser(item.target, PAGE_SIZE, after);
      // Each organization on its own: the calls for one never touch the groups of another.
      for (const { membership, tenant } of page) {
        // The tenant's status too: a member item must not enable a suspended tenant's organization again.
        await identity.ensureOrganization(tenant.id, tenant.name, isEnabled(tenant));
        await identity.addMember(tenant.id, membership.userId);
        await identity.setRole(tenant.id, membership.userId, membership.role);
      }
      const last = page.at(-1);
      if (page.length < PAGE_SIZE || last === undefined) return;
      after = { at: last.membership.joinedAt, key: last.tenant.id };
    }
  }
}
