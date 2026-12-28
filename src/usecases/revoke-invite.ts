import type { Store } from "./ports.js";
import { assertTenantAdmin, tenantNotFound } from "./support.js";

/**
 * Ends an invite at once by deleting it. Memberships it gave stay. One that is gone already is no error, so a repeated
 * request is harmless. A suspended tenant's admins may do it too: its codes work again after a reactivation.
 */
export class RevokeInvite {
  constructor(private readonly deps: { store: Store }) {}

  execute({ tenantId, inviteId, callerId }: { tenantId: string; inviteId: string; callerId: string }): Promise<void> {
    return this.deps.store.transaction(async ({ tenants, memberships, invites }) => {
      // Before the invite's row, as in a join.
      if ((await tenants.findById(tenantId, { lock: true })) === null) throw tenantNotFound();
      await assertTenantAdmin(memberships, tenantId, callerId);
      await invites.revoke(tenantId, inviteId);
    });
  }
}
