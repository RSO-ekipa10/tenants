import { memberJoinedEvent, tenantCreatedEvent } from "../domain/events.js";
import { newMembership } from "../domain/membership.js";
import type { Membership } from "../domain/membership.js";
import { newTenant } from "../domain/tenant.js";
import type { Tenant } from "../domain/tenant.js";
import { Conflict, Forbidden, guardDomain } from "./errors.js";
import type { Caller, UseCaseDeps } from "./ports.js";
import { eventContext, outboxMessage } from "./support.js";

export interface CreateTenantInput {
  name: string;
  slug: string;
  caller: Caller;
  /** The token's `email_verified`. Every tenant costs each service a schema, so creating one takes a real mailbox. */
  emailVerified: boolean;
}

export interface CreateTenantResult {
  tenant: Tenant;
  /** The caller's: the creator is the tenant's first tenant admin. */
  membership: Membership;
}

/**
 * A user creates a tenant and is its tenant admin from the start: the tenant, the membership, TenantCreated,
 * MemberJoined and the identity-sync items of both in one transaction. The identity provider is not called: the worker
 * catches up afterwards (ADR-054), so a provider outage does not fail the request.
 */
export class CreateTenant {
  constructor(private readonly deps: UseCaseDeps) {}

  async execute(input: CreateTenantInput): Promise<CreateTenantResult> {
    const { store, clock, ids } = this.deps;
    if (!input.emailVerified) {
      throw new Forbidden("email_not_verified", "Verify your e-mail address before you create an organization");
    }
    const now = clock.now();
    const userId = input.caller.userId;
    const tenant = guardDomain(() => newTenant({ id: ids.newId(), name: input.name, slug: input.slug, createdBy: userId, now }));

    // Answers the usual case early; a race is decided by the unique slug of the insert.
    if (await store.repositories.tenants.findBySlug(tenant.slug)) {
      throw new Conflict("slug_taken", `The slug "${tenant.slug}" is already taken`);
    }

    const membership = newMembership({ tenantId: tenant.id, userId, role: "tenant-admin", now });
    const created = tenantCreatedEvent(tenant, eventContext(this.deps, input.caller, now));
    const joined = memberJoinedEvent(membership, eventContext(this.deps, input.caller, now), { via: "created" });

    await store.transaction(async (repositories) => {
      await repositories.tenants.insert(tenant);
      await repositories.memberships.insert(membership);
      await repositories.outbox.add(outboxMessage("TenantCreated", created, tenant.id, now));
      await repositories.outbox.add(outboxMessage("MemberJoined", joined, userId, now));
      // The member item makes sure of the organization too, so the worker may take the two in any order.
      await repositories.identitySync.enqueue("tenant", tenant.id, now);
      await repositories.identitySync.enqueue("member", userId, now);
    });

    return { tenant, membership };
  }
}
