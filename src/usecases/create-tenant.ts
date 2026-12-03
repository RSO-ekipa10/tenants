import { tenantCreatedEvent } from "../domain/events.js";
import { newInvite } from "../domain/invite.js";
import type { Role } from "../domain/role.js";
import { newTenant } from "../domain/tenant.js";
import type { Tenant } from "../domain/tenant.js";
import { Conflict, guardDomain } from "./errors.js";
import type { Caller, UseCaseDeps } from "./ports.js";
import { eventContext, outboxMessage } from "./support.js";

export interface CreateTenantInput {
  name: string;
  slug: string;
  caller: Caller;
}

export interface IssuedInvite {
  /** Only in this answer: the store keeps the hash. */
  code: string;
  role: Role;
  maxUses: number;
  expiresAt: Date;
}

export interface CreateTenantResult {
  tenant: Tenant;
  adminInvite: IssuedInvite;
}

/**
 * A platform admin creates a tenant: the tenant, its one-time admin invite, TenantCreated and an identity-sync item in
 * one transaction. The identity provider is not called; the worker creates the organization afterwards (ADR-054), so a
 * failed request leaves nothing in the provider and a provider outage does not fail the request.
 */
export class CreateTenant {
  constructor(
    private readonly deps: UseCaseDeps,
    private readonly adminInviteTtlHours: number,
  ) {}

  async execute(input: CreateTenantInput): Promise<CreateTenantResult> {
    const { store, clock, ids } = this.deps;
    const now = clock.now();
    const createdBy = input.caller.userId;
    const tenant = guardDomain(() => newTenant({ id: ids.newId(), name: input.name, slug: input.slug, createdBy, now }));

    // Answers the usual case early; a race is decided by the unique slug of the insert.
    if (await store.repositories.tenants.findBySlug(tenant.slug)) {
      throw new Conflict("slug_taken", `The slug "${tenant.slug}" is already taken`);
    }

    const code = ids.newInviteCode();
    const invite = guardDomain(() =>
      newInvite({ code, tenantId: tenant.id, role: "tenant-admin", maxUses: 1, expiresInHours: this.adminInviteTtlHours, createdBy, now }),
    );
    const event = tenantCreatedEvent(tenant, eventContext(this.deps, input.caller, now));

    await store.transaction(async (repositories) => {
      await repositories.tenants.insert(tenant);
      await repositories.invites.insert(invite);
      await repositories.outbox.add(outboxMessage("TenantCreated", event, tenant.id, now));
      await repositories.identitySync.enqueue("tenant", tenant.id, now);
    });

    return { tenant, adminInvite: { code, role: invite.role, maxUses: invite.maxUses, expiresAt: invite.expiresAt } };
  }
}
