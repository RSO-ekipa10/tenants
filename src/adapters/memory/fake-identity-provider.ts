import type { Role } from "../../domain/role.js";
import type { TenantStatus } from "../../domain/tenant.js";
import { IdentityProviderRejected, IdentityProviderUnavailable } from "../../usecases/errors.js";
import type { IdentityProvider } from "../../usecases/ports.js";

/** The two role groups of every organization. */
export const ROLE_GROUPS: readonly Role[] = ["tenant-admin", "trader"];

/** An identity provider in memory: for the tests, and for local runs without Keycloak. */
export class FakeIdentityProvider implements IdentityProvider {
  /** Organization name by tenant id. */
  readonly organizations = new Map<string, string>();
  /** The status each organization carries, by tenant id. */
  readonly statuses = new Map<string, TenantStatus>();
  /** The tenant ids of the disabled organizations: those of the suspended tenants. */
  readonly disabled = new Set<string>();
  /** The role groups of each organization, by tenant id. */
  readonly groups = new Map<string, Set<Role>>();
  /** "<tenantId>:<userId>" for every member. */
  readonly members = new Set<string>();
  /** The one role group of each member, by "<tenantId>:<userId>". */
  readonly roles = new Map<string, Role>();
  /** Every call in order, as "method:argument:...". */
  readonly calls: string[] = [];
  /** When false, every call fails as if the provider could not be reached. */
  available = true;
  /** When set, every call fails as if the provider answered this status and refused. */
  rejectWith: number | null = null;

  ensureOrganization(tenantId: string, name: string, status: TenantStatus): Promise<void> {
    return this.call(`ensureOrganization:${tenantId}`, () => {
      this.organizations.set(tenantId, name);
      this.groups.set(tenantId, new Set(ROLE_GROUPS));
      this.statuses.set(tenantId, status);
      if (status === "active") this.disabled.delete(tenantId);
      else this.disabled.add(tenantId);
    });
  }

  addMember(tenantId: string, userId: string): Promise<void> {
    return this.call(`addMember:${tenantId}:${userId}`, () => this.members.add(`${tenantId}:${userId}`));
  }

  setRole(tenantId: string, userId: string, role: Role): Promise<void> {
    return this.call(`setRole:${tenantId}:${userId}:${role}`, () => {
      if (!this.members.has(`${tenantId}:${userId}`)) throw new IdentityProviderRejected(404, "Not a member of the organization");
      this.roles.set(`${tenantId}:${userId}`, role);
    });
  }

  /** A member's role group in one organization. */
  roleOf(tenantId: string, userId: string): Role | undefined {
    return this.roles.get(`${tenantId}:${userId}`);
  }

  private call(description: string, effect: () => unknown): Promise<void> {
    this.calls.push(description);
    try {
      if (!this.available) throw new IdentityProviderUnavailable("The fake identity provider is unavailable");
      if (this.rejectWith !== null) throw new IdentityProviderRejected(this.rejectWith, `The fake identity provider answered ${this.rejectWith}`);
      effect();
      return Promise.resolve();
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
  }
}
