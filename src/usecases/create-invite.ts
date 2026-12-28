import { newInvite } from "../domain/invite.js";
import type { Role } from "../domain/role.js";
import { guardDomain } from "./errors.js";
import type { Caller, UseCaseDeps } from "./ports.js";
import { assertTenantAdmin, tenantNotFound } from "./support.js";
import { assertActive } from "./tenant-status.js";

export interface IssuedInvite {
  id: string;
  /** Only in this answer: the store keeps the hash. */
  code: string;
  role: Role;
  maxUses: number;
  expiresAt: Date;
}

export interface CreateInviteInput {
  tenantId: string;
  role: Role;
  maxUses: number;
  expiresInHours: number;
  caller: Caller;
}

export class CreateInvite {
  constructor(private readonly deps: UseCaseDeps) {}

  execute(input: CreateInviteInput): Promise<IssuedInvite> {
    const { store, clock, ids } = this.deps;
    const { tenantId, role, maxUses, expiresInHours, caller } = input;
    return store.transaction(async ({ tenants, memberships, invites }) => {
      // The lock that role changes and suspensions take: a demotion or a suspension that committed first is seen.
      const tenant = await tenants.findById(tenantId, { lock: true });
      if (tenant === null) throw tenantNotFound();
      await assertTenantAdmin(memberships, tenantId, caller.userId);
      assertActive(tenant);
      const code = ids.newInviteCode();
      const invite = guardDomain(() => newInvite({ id: ids.newId(), code, tenantId, role, maxUses, expiresInHours, createdBy: caller.userId, now: clock.now() }));
      await invites.insert(invite);
      return { id: invite.id, code, role: invite.role, maxUses: invite.maxUses, expiresAt: invite.expiresAt };
    });
  }
}
