import type { Membership } from "../domain/membership.js";
import type { Store } from "./ports.js";
import { readPage, tenantNotFound } from "./support.js";
import type { PageInput, PageOf } from "./support.js";

export class ListMembers {
  constructor(private readonly store: Store) {}

  async execute(input: PageInput & { tenantId: string }): Promise<PageOf<Membership>> {
    const { tenants, memberships } = this.store.repositories;
    if ((await tenants.findById(input.tenantId)) === null) throw tenantNotFound();
    return readPage(
      input,
      (limit, after) => memberships.list(input.tenantId, limit, after),
      (member) => ({ at: member.joinedAt, key: member.userId }),
    );
  }
}
