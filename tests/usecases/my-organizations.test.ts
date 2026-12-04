import { describe, expect, it } from "vitest";
import { caller, createCore } from "../support/harness.js";

/** A core where "user-1" joined these organizations in this order, as their admin. */
async function memberOf(...slugs: string[]) {
  const core = createCore();
  const ids: string[] = [];
  for (const slug of slugs) {
    const { tenant, adminInvite } = await core.useCases.createTenant.execute({ name: `Org ${slug}`, slug, caller: caller("platform-1") });
    await core.useCases.acceptInvite.execute({ code: adminInvite.code, caller: caller("user-1") });
    ids.push(tenant.id);
    core.clock.tick();
  }
  return { ...core, ids, list: core.useCases.listMyOrganizations };
}

describe("ListMyOrganizations", () => {
  it("lists the user's organizations oldest first, the alias being the tenant id", async () => {
    const { list, ids } = await memberOf("one", "two");

    const page = await list.execute({ userId: "user-1" });

    expect(page.items).toEqual([
      { alias: ids[0], tenantId: ids[0], name: "Org one", slug: "one", role: "tenant-admin", joinedAt: expect.any(Date) },
      { alias: ids[1], tenantId: ids[1], name: "Org two", slug: "two", role: "tenant-admin", joinedAt: expect.any(Date) },
    ]);
    expect(page.nextCursor).toBeNull();
  });

  it("pages with a cursor, also through memberships that share a join time", async () => {
    const core = await memberOf("one", "two", "three");
    // A fourth organization joined in the same millisecond as the third: the tenant id breaks the tie.
    const { tenant, adminInvite } = await core.useCases.createTenant.execute({ name: "Org four", slug: "four", caller: caller("platform-1") });
    core.clock.advanceMs(-1);
    await core.useCases.acceptInvite.execute({ code: adminInvite.code, caller: caller("user-1") });

    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await core.list.execute({ userId: "user-1", limit: 1, cursor });
      seen.push(...page.items.map((item) => item.tenantId));
      cursor = page.nextCursor ?? undefined;
    } while (cursor !== undefined);

    expect(seen.slice(0, 2)).toEqual(core.ids.slice(0, 2));
    expect([...seen.slice(2)].sort()).toEqual([core.ids[2], tenant.id].sort());
    expect(seen).toHaveLength(4);
  });

  it("shows nobody else's memberships, and an empty page to a user without any", async () => {
    const { list, useCases } = await memberOf("one");
    const other = await useCases.createTenant.execute({ name: "Other", slug: "other", caller: caller("platform-1") });
    await useCases.acceptInvite.execute({ code: other.adminInvite.code, caller: caller("user-2") });

    expect((await list.execute({ userId: "user-1" })).items).toHaveLength(1);
    await expect(list.execute({ userId: "nobody" })).resolves.toEqual({ items: [], nextCursor: null, identityPending: false });
  });

  it("is identity-pending until the worker has brought the provider in line", async () => {
    const { list, identitySync } = await memberOf("one");

    expect((await list.execute({ userId: "user-1" })).identityPending).toBe(true);
    await identitySync.runOnce();
    expect((await list.execute({ userId: "user-1" })).identityPending).toBe(false);
  });

  it("refuses a limit out of range and a cursor whose key is no tenant id", async () => {
    const { list } = await memberOf("one");
    const forged = Buffer.from(JSON.stringify({ a: "2026-11-01T10:00:00.000Z", k: "user-1" })).toString("base64url");

    await expect(list.execute({ userId: "user-1", limit: 0 })).rejects.toMatchObject({ fields: [{ field: "limit" }] });
    await expect(list.execute({ userId: "user-1", cursor: forged })).rejects.toMatchObject({ fields: [{ field: "cursor" }] });
  });
});
