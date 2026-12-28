import { newInvite } from "../domain/invite.js";
import type { Role } from "../domain/role.js";
import { TooMany, guardDomain } from "./errors.js";
import type { Caller, InviteRepository, UseCaseDeps } from "./ports.js";
import { HOUR_MS, assertTenantAdmin, secondsUntilFree, tenantNotFound, windowStart } from "./support.js";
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

/**
 * An organization makes only so many invites in an hour, counted under the lock. A demotion deletes the open admin invites
 * of the demoted admin in its own transaction, so somebody who had made millions of them could not be demoted any more.
 */
export class CreateInvite {
  constructor(
    private readonly deps: UseCaseDeps,
    /** Invites of one tenant in the last hour. */
    private readonly perHourMax: number,
  ) {}

  execute(input: CreateInviteInput): Promise<IssuedInvite> {
    const { store, clock, ids } = this.deps;
    const { tenantId, role, maxUses, expiresInHours, caller } = input;
    return store.transaction(async ({ tenants, memberships, invites }) => {
      // The lock that role changes and suspensions take: a demotion or a suspension that committed first is seen.
      const tenant = await tenants.findById(tenantId, { lock: true });
      if (tenant === null) throw tenantNotFound();
      await assertTenantAdmin(memberships, tenantId, caller.userId);
      assertActive(tenant);
      const now = clock.now();
      await this.assertHourHasRoom(invites, tenantId, now);
      const code = ids.newInviteCode();
      const invite = guardDomain(() => newInvite({ id: ids.newId(), code, tenantId, role, maxUses, expiresInHours, createdBy: caller.userId, now }));
      await invites.insert(invite);
      return { id: invite.id, code, role: invite.role, maxUses: invite.maxUses, expiresAt: invite.expiresAt };
    });
  }

  private async assertHourHasRoom(invites: InviteRepository, tenantId: string, now: Date): Promise<void> {
    const lastHour = await invites.countSince(tenantId, windowStart(HOUR_MS, now));
    if (lastHour.count < this.perHourMax) return;
    throw new TooMany("invite_creation_busy", "Many invites were made in this organization in the last hour; try again later", secondsUntilFree(lastHour.oldest, HOUR_MS, now));
  }
}
