import { memberRoleChangedEvent, natsSubject } from "../domain/events.js";
import { assertAdminRemains } from "../domain/membership.js";
import type { Membership } from "../domain/membership.js";
import type { Role } from "../domain/role.js";
import { TooMany, guardDomain } from "./errors.js";
import type { Caller, OutboxRepository, UseCaseDeps } from "./ports.js";
import { DAY_MS, assertTenantAdmin, eventContext, memberNotFound, outboxMessage, secondsUntilFree, windowStart } from "./support.js";
import { assertActive } from "./tenant-status.js";

export interface ChangeMemberRoleInput {
  tenantId: string;
  userId: string;
  role: Role;
  caller: Caller;
}

/**
 * Sets a member's role, writes MemberRoleChanged and queues the user for the identity provider, in one transaction.
 *
 * The tenant row is locked before anything is read, which makes it a mutex for the role changes of that tenant.
 * Everything after the lock sees the current rows: whether the caller still is a tenant admin, whether the role is
 * unchanged, how many admins there are, and the oldRole of the event. Two changes that come together therefore apply
 * one on top of the other, so a demotion sent twice is a no-op the second time, two admins who demote each other at
 * once cannot both succeed, and a demoted admin cannot undo the demotion with the role an older token still carries.
 * Nor with a code made earlier: their open admin invites go in the same transaction.
 *
 * Every change is an event that the broker keeps for a month and the audit log for good, so an organization has only so
 * many in a day. They are counted under the lock, by their events. Taking rights away always works: an admin could
 * otherwise use the day up and could not be removed. It needs no limit of its own, since nobody loses the role without having got it before.
 */
export class ChangeMemberRole {
  constructor(
    private readonly deps: UseCaseDeps,
    /** Role changes of one tenant in the last 24 hours. */
    private readonly perDayMax: number,
  ) {}

  execute(input: ChangeMemberRoleInput): Promise<Membership> {
    const { tenantId, userId, role, caller } = input;

    return this.deps.store.transaction(async ({ tenants, memberships, invites, outbox, identitySync }) => {
      // An unknown tenant looks like an unknown member: the path names a member.
      const tenant = await tenants.findById(tenantId, { lock: true });
      if (tenant === null) throw memberNotFound();
      await assertTenantAdmin(memberships, tenantId, caller.userId);
      assertActive(tenant);
      const member = await memberships.find(tenantId, userId);
      if (member === null) throw memberNotFound();
      if (member.role === role) return member;

      const admins = await memberships.countAdmins(tenantId);
      guardDomain(() => assertAdminRemains(member.role, role, admins));

      // Only now, holding the lock: a time read before the wait could be older than the change that went first.
      const now = this.deps.clock.now();
      if (role === "tenant-admin") await this.assertDayHasRoom(outbox, tenantId, now);
      const change = { tenantId, userId, oldRole: member.role, newRole: role, changedBy: caller.userId, changedAt: now };
      const event = memberRoleChangedEvent(change, eventContext(this.deps, caller, now));
      const updated = await memberships.updateRole(tenantId, userId, role, now);
      if (member.role === "tenant-admin") await invites.revokeAdminInvitesOf(tenantId, userId, now);
      await outbox.add(outboxMessage("MemberRoleChanged", event, userId, now));
      // The new role group in the identity provider follows from the worker; tokens show it after their next refresh.
      await identitySync.enqueue("member", userId, now);
      return updated;
    });
  }

  private async assertDayHasRoom(outbox: OutboxRepository, tenantId: string, now: Date): Promise<void> {
    const lastDay = await outbox.countSince(natsSubject("MemberRoleChanged", tenantId), windowStart(DAY_MS, now));
    if (lastDay.count < this.perDayMax) return;
    throw new TooMany("role_change_busy", "Many roles were changed in this organization in the last day; try again later", secondsUntilFree(lastDay.oldest, DAY_MS, now));
  }
}
