import type { Membership } from "../domain/membership.js";
import type { Role } from "../domain/role.js";
import type { Store } from "./ports.js";
import { assertTenantAdmin, memberCursorKey, readPage, tenantNotFound } from "./support.js";
import type { PageInput, PageOf } from "./support.js";

export class ListMembers {
  constructor(private readonly store: Store) {}

  /** `role` narrows the list, e.g. to ask whether the caller is the only tenant admin. */
  async execute(input: PageInput & { tenantId: string; callerId: string; role?: Role | undefined }): Promise<PageOf<Membership>> {
    const { tenants, memberships } = this.store.repositories;
    if ((await tenants.findById(input.tenantId)) === null) throw tenantNotFound();
    await assertTenantAdmin(memberships, input.tenantId, input.callerId);
    return readPage(input, {
      rows: (limit, after) => memberships.list(input.tenantId, limit, after, input.role ?? null),
      positionOf: (member) => ({ at: member.joinedAt, key: member.userId }),
      cursorKey: memberCursorKey,
    });
  }
}
