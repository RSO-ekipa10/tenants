import type { TenantStatus } from "../domain/tenant.js";
import type { Store, TenantSummary } from "./ports.js";
import { readPage, tenantCursorKey } from "./support.js";
import type { PageInput, PageOf } from "./support.js";

/** The platform admin's list: every tenant, or those of one status, with its number of members. */
export class ListTenants {
  constructor(private readonly store: Store) {}

  execute(input: PageInput & { status?: TenantStatus | undefined }): Promise<PageOf<TenantSummary>> {
    const { tenants } = this.store.repositories;
    return readPage(input, {
      rows: (limit, after) => tenants.list(limit, after, input.status ?? null),
      positionOf: ({ tenant }) => ({ at: tenant.createdAt, key: tenant.id }),
      cursorKey: tenantCursorKey,
    });
  }
}
