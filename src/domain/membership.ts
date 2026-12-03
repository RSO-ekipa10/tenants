import type { Role } from "./role.js";

export interface Membership {
  readonly tenantId: string;
  /** Subject of the identity provider. One membership per user and tenant; a user may be in several tenants. */
  readonly userId: string;
  readonly role: Role;
  readonly joinedAt: Date;
  readonly updatedAt: Date;
}

export function newMembership(input: { tenantId: string; userId: string; role: Role; now: Date }): Membership {
  return { tenantId: input.tenantId, userId: input.userId, role: input.role, joinedAt: input.now, updatedAt: input.now };
}
