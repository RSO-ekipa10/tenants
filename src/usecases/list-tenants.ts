import type { Tenant } from "../domain/tenant.js";
import type { Store } from "./ports.js";
import { readPage, tenantCursorKey } from "./support.js";
import type { PageInput, PageOf } from "./support.js";

export class ListTenants {
  constructor(private readonly store: Store) {}

  execute(input: PageInput): Promise<PageOf<Tenant>> {
    const { tenants } = this.store.repositories;
    return readPage(input, {
      rows: (limit, after) => tenants.list(limit, after),
      positionOf: (tenant) => ({ at: tenant.createdAt, key: tenant.id }),
      cursorKey: tenantCursorKey,
    });
  }
}
