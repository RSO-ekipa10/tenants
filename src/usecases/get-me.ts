import type { Membership } from "../domain/membership.js";
import type { Role } from "../domain/role.js";
import { isTenantId } from "../domain/tenant.js";
import type { TenantStatus } from "../domain/tenant.js";
import type { Store } from "./ports.js";
import { identitySyncKey } from "./support.js";

export interface GetMeInput {
  userId: string;
  /** The tenant claim of the presented token. */
  tokenTenantId: string | null;
  /** The token's effective roles; its tenant role comes from its organization's group (token contract v2). */
  tokenRoles: readonly string[];
}

export interface Me {
  userId: string;
  tenantId: string | null;
  role: Role | null;
  /** Of the tenant above; a suspended one can be read, not changed. */
  tenantStatus: TenantStatus | null;
  tokenTenantId: string | null;
  /** The token's tenant or role is not what the database says: the UI renews the token. */
  tokenNeedsRefresh: boolean;
  /**
   * The user's change is still queued for the identity provider, so a renewed token would still show the old state:
   * renewing helps only once this is false.
   */
  identityPending: boolean;
}

/** The membership role a token carries: tenant-admin before trader; platform-admin is none. */
export function tokenMembershipRole(tokenRoles: readonly string[]): Role | null {
  if (tokenRoles.includes("tenant-admin")) return "tenant-admin";
  return tokenRoles.includes("trader") ? "trader" : null;
}

/**
 * The caller as the token's organization sees them. Without an organization in the token, the user's only membership
 * is shown if there is exactly one, so a client that has just joined learns that its token is behind.
 */
export class GetMe {
  constructor(private readonly store: Store) {}

  async execute(input: GetMeInput): Promise<Me> {
    const membership = await this.membershipFor(input);
    const tenantId = membership?.tenantId ?? null;
    const role = membership?.role ?? null;
    const tenant = tenantId === null ? null : await this.store.repositories.tenants.findById(tenantId);
    return {
      userId: input.userId,
      tenantId,
      role,
      tenantStatus: tenant?.status ?? null,
      tokenTenantId: input.tokenTenantId,
      tokenNeedsRefresh: tenantId !== input.tokenTenantId || role !== tokenMembershipRole(input.tokenRoles),
      identityPending: await this.store.isIdentitySyncPending(identitySyncKey("member", input.userId)),
    };
  }

  private async membershipFor({ userId, tokenTenantId }: GetMeInput): Promise<Membership | null> {
    const { memberships } = this.store.repositories;
    // Any other alias is of an organization that somebody made in the provider's console, and no key of ours.
    if (tokenTenantId !== null) return isTenantId(tokenTenantId) ? memberships.find(tokenTenantId, userId) : null;
    const own = await memberships.listByUser(userId, 2, null);
    return own.length === 1 ? (own[0]?.membership ?? null) : null;
  }
}
