import type { Role } from "../domain/role.js";
import type { TenantStatus } from "../domain/tenant.js";
import type { Store } from "./ports.js";
import { identitySyncKey, readPage, tenantCursorKey } from "./support.js";
import type { PageInput, PageOf } from "./support.js";

export interface MyOrganization {
  /** What the sign-in scope names after "chance-organization:"; the organization's alias is the tenant id. */
  alias: string;
  tenantId: string;
  name: string;
  slug: string;
  role: Role;
  joinedAt: Date;
  status: TenantStatus;
}

export interface MyOrganizationsPage extends PageOf<MyOrganization> {
  /** The user's queue item is still waiting: the identity provider may lack one of these memberships. */
  identityPending: boolean;
}

/** The caller's organizations, oldest membership first, in pages like every other list (a user may join any number). */
export class ListMyOrganizations {
  constructor(private readonly store: Store) {}

  async execute(input: PageInput & { userId: string }): Promise<MyOrganizationsPage> {
    const { memberships } = this.store.repositories;
    const page = await readPage(input, {
      rows: (limit, after) => memberships.listByUser(input.userId, limit, after),
      positionOf: ({ membership }) => ({ at: membership.joinedAt, key: membership.tenantId }),
      cursorKey: tenantCursorKey,
    });
    return {
      items: page.items.map(({ membership, tenant }) => ({
        alias: tenant.id,
        tenantId: tenant.id,
        name: tenant.name,
        slug: tenant.slug,
        role: membership.role,
        joinedAt: membership.joinedAt,
        status: tenant.status,
      })),
      nextCursor: page.nextCursor,
      identityPending: await this.store.isIdentitySyncPending(identitySyncKey("member", input.userId)),
    };
  }
}
