import { DomainError } from "./errors.js";
import type { Role } from "./role.js";

export interface Membership {
  readonly tenantId: string;
  /** Subject of the identity provider. The database still allows one tenant per user (memberships_user_id_key). */
  readonly userId: string;
  readonly role: Role;
  readonly joinedAt: Date;
  /** The last role change; the join time until there is one. */
  readonly updatedAt: Date;
}

export function newMembership(input: { tenantId: string; userId: string; role: Role; now: Date }): Membership {
  return { tenantId: input.tenantId, userId: input.userId, role: input.role, joinedAt: input.now, updatedAt: input.now };
}

/**
 * A tenant without a tenant admin could never invite or promote anyone again, so the last admin keeps the role.
 * `admins` counts the tenant admins before the change.
 */
export function assertAdminRemains(from: Role, to: Role, admins: number): void {
  const demotesAnAdmin = from === "tenant-admin" && to !== "tenant-admin";
  if (demotesAnAdmin && admins <= 1) {
    throw new DomainError("last_admin", "The last tenant admin of a tenant cannot give up the role", "role");
  }
}
