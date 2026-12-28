import { memberJoinedEvent } from "../domain/events.js";
import { assertInviteUsable, hashInviteCode } from "../domain/invite.js";
import { newMembership } from "../domain/membership.js";
import type { Role } from "../domain/role.js";
import { guardDomain, NotFound } from "./errors.js";
import type { Caller, UseCaseDeps } from "./ports.js";
import { eventContext, outboxMessage } from "./support.js";
import { assertJoinable } from "./tenant-status.js";

export interface AcceptInviteInput {
  code: string;
  caller: Caller;
}

export interface AcceptInviteResult {
  tenantId: string;
  role: Role;
}

const notFound = () => new NotFound("invite_not_found", "Invite not found");

/**
 * A user joins the invite's tenant; members of other tenants too, one membership per tenant. The usual refusals are
 * answered before any transaction. The transaction locks the tenant and then the invite row, checks both again, adds the
 * membership, counts the use, writes MemberJoined and queues the user for the identity provider, which the worker
 * updates afterwards. Tenant before invite, as everywhere: the other way round two transactions could wait for each other.
 */
export class AcceptInvite {
  constructor(private readonly deps: UseCaseDeps) {}

  async execute(input: AcceptInviteInput): Promise<AcceptInviteResult> {
    const { store, clock } = this.deps;
    const userId = input.caller.userId;
    const codeHash = hashInviteCode(input.code);
    const answer = (membership: { tenantId: string; role: Role }): AcceptInviteResult => ({ tenantId: membership.tenantId, role: membership.role });

    const invite = await store.repositories.invites.findByHash(codeHash);
    if (!invite) throw notFound();

    // Before the validity check: a member repeating the call (a lost answer) may have used the invite up itself.
    const existing = await store.repositories.memberships.find(invite.tenantId, userId);
    if (existing) return answer(existing);
    guardDomain(() => assertInviteUsable(invite, clock.now()));
    const tenant = await store.repositories.tenants.findById(invite.tenantId);
    if (tenant) assertJoinable(tenant);

    try {
      return await store.transaction(async (repositories) => {
        const current = await repositories.tenants.findById(invite.tenantId, { lock: true });
        if (current) assertJoinable(current);
        const locked = await repositories.invites.findByHash(codeHash, { lock: true });
        if (!locked) throw notFound();
        // Read under the locks, so the join times of one tenant follow the commit order.
        const now = clock.now();
        guardDomain(() => assertInviteUsable(locked, now));
        const membership = newMembership({ tenantId: locked.tenantId, userId, role: locked.role, now });
        await repositories.memberships.insert(membership);
        await repositories.invites.incrementUses(codeHash);
        const event = memberJoinedEvent(membership, eventContext(this.deps, input.caller, now), { via: "invite" });
        await repositories.outbox.add(outboxMessage("MemberJoined", event, userId, now));
        await repositories.identitySync.enqueue("member", userId, now);
        return answer(membership);
      });
    } catch (error) {
      // A simultaneous request of the same user won: this one was rolled back by the unique (tenant, user) or by the
      // other one using up a single-use invite. The membership that exists now makes it a repeat.
      const current = await store.repositories.memberships.find(invite.tenantId, userId).catch(() => null);
      if (current) return answer(current);
      throw error;
    }
  }
}
