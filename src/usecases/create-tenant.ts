import { memberJoinedEvent, tenantCreatedEvent } from "../domain/events.js";
import { newMembership } from "../domain/membership.js";
import type { Membership } from "../domain/membership.js";
import { RESERVED_SLUGS, newTenant } from "../domain/tenant.js";
import type { Tenant } from "../domain/tenant.js";
import { Conflict, Forbidden, LimitReached, TemporarilyClosed, TooMany, guardDomain } from "./errors.js";
import type { Caller, TenantRepository, UseCaseDeps } from "./ports.js";
import { HOUR_MS, eventContext, outboxMessage, secondsUntilFree, windowStart } from "./support.js";

export interface CreateTenantInput {
  name: string;
  slug: string;
  caller: Caller;
  /** The token's `email_verified`. Every tenant costs each service a schema, so creating one takes a real mailbox. */
  emailVerified: boolean;
}

/** How many tenants may be created (ADR-065). Each tenant costs every service a schema and the identity provider an organization. */
export interface TenantCreationLimits {
  /** Tenants one user may have created, whatever their status now. */
  perUserMax: number;
  /** Tenants created across the platform in the last hour. */
  perHourMax: number;
  /** False pauses all creation, e.g. during a wave of spam. */
  open: boolean;
}

/** What a paused creation asks the client to wait; the switch is an operator's decision, not a known end. */
export const PAUSED_RETRY_AFTER_SECONDS = 300;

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
  constructor(
    private readonly deps: UseCaseDeps,
    private readonly limits: TenantCreationLimits,
  ) {}

  /** The cheapest refusal comes first, and nothing is written by any of them. */
  async execute(input: CreateTenantInput): Promise<CreateTenantResult> {
    const { store, clock, ids } = this.deps;
    const { tenants } = store.repositories;
    if (!input.emailVerified) {
      throw new Forbidden("email_not_verified", "Verify your e-mail address before you create an organization");
    }
    if (!this.limits.open) {
      throw new TemporarilyClosed("tenant_creation_paused", "Creating organizations is paused for now; try again later", PAUSED_RETRY_AFTER_SECONDS);
    }
    const now = clock.now();
    const userId = input.caller.userId;
    const tenant = guardDomain(() => newTenant({ id: ids.newId(), name: input.name, slug: input.slug, createdBy: userId, now }));

    await this.assertHourHasRoom(tenants, now);
    await this.assertBelowUserLimit(tenants, userId);

    // Answers the usual case early; a race is decided by the unique slug of the insert.
    if (RESERVED_SLUGS.has(tenant.slug) || (await tenants.findBySlug(tenant.slug))) {
      throw new Conflict("slug_taken", `The slug "${tenant.slug}" is already taken`);
    }

    const membership = newMembership({ tenantId: tenant.id, userId, role: "tenant-admin", now });
    const created = tenantCreatedEvent(tenant, eventContext(this.deps, input.caller, now));
    const joined = memberJoinedEvent(membership, eventContext(this.deps, input.caller, now), { via: "created" });

    await store.transaction(async (repositories) => {
      // Counted again under the lock: of requests that come together, no more pass than the limits have left.
      await repositories.tenants.lockCreations();
      await this.assertHourHasRoom(repositories.tenants, now);
      await this.assertBelowUserLimit(repositories.tenants, userId);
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

  private async assertHourHasRoom(tenants: TenantRepository, now: Date): Promise<void> {
    const usedUp = await tenants.nthNewestSince(this.limits.perHourMax, windowStart(HOUR_MS, now));
    if (usedUp === null) return;
    throw new TooMany("tenant_creation_busy", "Many organizations were created in the last hour; try again later", secondsUntilFree(usedUp, HOUR_MS, now));
  }

  private async assertBelowUserLimit(tenants: TenantRepository, userId: string): Promise<void> {
    const { perUserMax } = this.limits;
    if ((await tenants.countCreatedBy(userId)) >= perUserMax) {
      throw new LimitReached("tenant_limit_reached", `You have created ${perUserMax} organizations, the most one user may create`, perUserMax);
    }
  }
}
