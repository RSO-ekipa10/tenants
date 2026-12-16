import { tenantReactivatedEvent, tenantSuspendedEvent } from "../domain/events.js";
import { reactivateTenant, suspendTenant } from "../domain/tenant.js";
import type { Tenant } from "../domain/tenant.js";
import { Forbidden, guardDomain } from "./errors.js";
import type { Caller, UseCaseDeps } from "./ports.js";
import { eventContext, outboxMessage, tenantNotFound } from "./support.js";

export interface SuspendTenantInput {
  tenantId: string;
  reason: string;
  caller: Caller;
}

export interface ReactivateTenantInput {
  tenantId: string;
  caller: Caller;
}

/** What a suspended tenant's members may no longer do; reads, and withdrawals in payments, stay possible. */
export const tenantSuspended = (): Forbidden =>
  new Forbidden("tenant_suspended", "The organization is suspended by the platform operator; it can be read, not changed");

/** Refuses the work when the tenant is suspended. */
export function assertActive(tenant: Pick<Tenant, "status">): void {
  if (tenant.status === "suspended") throw tenantSuspended();
}

/** Refuses a join while the tenant is suspended: the same code, worded for someone who is no member yet. */
export function assertJoinable(tenant: Pick<Tenant, "status">): void {
  if (tenant.status === "suspended") {
    throw new Forbidden("tenant_suspended", "The organization is suspended by the platform operator and takes no new members until it is reactivated");
  }
}

type Change = (tenant: Tenant, now: Date) => Tenant | null;

/**
 * Locks the tenant row, applies the change and, when it changed anything, writes the row, its event and the sync item
 * that makes the identity provider enable or disable the organization. Nothing changes and no event goes out when the
 * tenant is in that state already, so a repeated request is harmless.
 */
async function changeStatus(deps: UseCaseDeps, tenantId: string, caller: Caller, change: Change): Promise<Tenant> {
  return deps.store.transaction(async ({ tenants, outbox, identitySync }) => {
    const current = await tenants.findById(tenantId, { lock: true });
    if (current === null) throw tenantNotFound();
    const now = deps.clock.now();
    const changed = guardDomain(() => change(current, now));
    if (changed === null) return current;

    await tenants.updateStatus(changed);
    const ctx = eventContext(deps, caller, now);
    const event = changed.status === "suspended" ? tenantSuspendedEvent(changed, ctx) : tenantReactivatedEvent(changed, ctx);
    await outbox.add(outboxMessage(changed.status === "suspended" ? "TenantSuspended" : "TenantReactivated", event, changed.id, now));
    await identitySync.enqueue("tenant", changed.id, now);
    return changed;
  });
}

/** The platform admin freezes a tenant (ADR-065); the role check is the web layer's. */
export class SuspendTenant {
  constructor(private readonly deps: UseCaseDeps) {}

  execute(input: SuspendTenantInput): Promise<Tenant> {
    return changeStatus(this.deps, input.tenantId, input.caller, (tenant, now) => suspendTenant(tenant, input.reason, now));
  }
}

export class ReactivateTenant {
  constructor(private readonly deps: UseCaseDeps) {}

  execute(input: ReactivateTenantInput): Promise<Tenant> {
    return changeStatus(this.deps, input.tenantId, input.caller, (tenant) => reactivateTenant(tenant));
  }
}
