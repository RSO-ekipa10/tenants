import { describe, expect, it } from "vitest";
import { MemoryStore } from "../../src/adapters/memory/memory-store.js";
import { newMembership } from "../../src/domain/membership.js";
import { newTenant } from "../../src/domain/tenant.js";
import { ValidationFailed } from "../../src/usecases/errors.js";
import { tokenMembershipRole } from "../../src/usecases/get-me.js";
import { USER_ID_MAX_LENGTH, decodeCursor, encodeCursor, memberCursorKey, tenantCursorKey } from "../../src/usecases/support.js";
import { caller, createCore } from "../support/harness.js";

const KEY = "00000000-0000-7000-8000-000000000001";
/** A cursor written by hand, the way a client could. */
const forged = (content: unknown): string => Buffer.from(JSON.stringify(content), "utf8").toString("base64url");

describe("ListTenants", () => {
  async function withTenants(...slugs: string[]) {
    const core = createCore();
    for (const slug of slugs) {
      core.clock.tick();
      await core.useCases.createTenant.execute({ name: slug.toUpperCase(), slug, emailVerified: true, caller: caller("platform-1") });
    }
    return core;
  }

  it("pages through the tenants oldest first", async () => {
    const { useCases } = await withTenants("alpha", "bravo", "charlie", "delta", "echo");
    const slugs: string[][] = [];
    let cursor: string | undefined;
    do {
      const page = await useCases.listTenants.execute({ limit: 2, cursor });
      slugs.push(page.items.map(({ tenant }) => tenant.slug));
      cursor = page.nextCursor ?? undefined;
    } while (cursor !== undefined);

    expect(slugs).toEqual([["alpha", "bravo"], ["charlie", "delta"], ["echo"]]);
  });

  it("gives 20 by default and no cursor after the last page", async () => {
    const { useCases } = await withTenants("alpha", "bravo", "charlie");
    await expect(useCases.listTenants.execute({})).resolves.toMatchObject({ items: { length: 3 }, nextCursor: null });
  });

  it("has no next page when the last page is exactly full", async () => {
    const { useCases } = await withTenants("alpha", "bravo");
    await expect(useCases.listTenants.execute({ limit: 2 })).resolves.toMatchObject({ items: { length: 2 }, nextCursor: null });
  });

  it.each([0, 101, 2.5])("refuses the limit %s", async (limit) => {
    const { useCases } = await withTenants("alpha");
    await expect(useCases.listTenants.execute({ limit })).rejects.toMatchObject({ kind: "validation", fields: [{ field: "limit" }] });
  });

  it("refuses a cursor that is no cursor", async () => {
    const { useCases } = await withTenants("alpha");
    await expect(useCases.listTenants.execute({ cursor: "not-a-cursor" })).rejects.toMatchObject({
      kind: "validation",
      fields: [{ field: "cursor" }],
    });
  });
});

describe("cursors", () => {
  it("come back as the position they were made from", () => {
    const position = { at: new Date("2026-11-01T10:00:00.123Z"), key: KEY };
    expect(decodeCursor(encodeCursor(position), tenantCursorKey)).toEqual(position);
    expect(decodeCursor(undefined, tenantCursorKey)).toBeNull();
  });

  it("take the first and the last instant they can hold", () => {
    for (const at of ["1970-01-01T00:00:00.000Z", "9999-12-31T23:59:59.999Z"]) {
      expect(decodeCursor(forged({ a: at, k: KEY }), tenantCursorKey)).toEqual({ at: new Date(at), key: KEY });
    }
  });

  it.each([
    ["a time that is no date", { a: "yesterday", k: KEY }],
    ["a time before 1970", { a: "1969-12-31T23:59:59.999Z", k: KEY }],
    ["year 0", { a: "0000-01-01T00:00:00.000Z", k: KEY }],
    ["a negative year", { a: "-000001-01-01T00:00:00.000Z", k: KEY }],
    ["year 10000", { a: "+010000-01-01T00:00:00.000Z", k: KEY }],
    ["the last date JavaScript knows", { a: "+275760-09-13T00:00:00.000Z", k: KEY }],
    ["February 30", { a: "2026-02-30T00:00:00.000Z", k: KEY }],
    ["no milliseconds", { a: "2026-11-01T10:00:00Z", k: KEY }],
    ["an offset instead of Z", { a: "2026-11-01T10:00:00.000+01:00", k: KEY }],
    ["a number as time", { a: 1_700_000_000_000, k: KEY }],
    ["no time", { k: KEY }],
    ["no key", { a: "2026-11-01T10:00:00.000Z" }],
    ["a number as key", { a: "2026-11-01T10:00:00.000Z", k: 7 }],
    ["JSON null", null],
    ["a JSON list", ["2026-11-01T10:00:00.000Z", KEY]],
    ["a JSON string", "2026-11-01T10:00:00.000Z"],
  ])("refuse %s", (_case, content) => {
    expect(() => decodeCursor(forged(content), tenantCursorKey)).toThrowError(ValidationFailed);
  });

  it("refuse bytes that are no JSON", () => {
    expect(() => decodeCursor(Buffer.from("{a:", "utf8").toString("base64url"), tenantCursorKey)).toThrowError(ValidationFailed);
  });

  const at = "2026-11-01T10:00:00.000Z";

  it.each(["not-a-uuid", "", `${KEY}x`, "00000000-0000-7000-8000-00000000000g"])("of the tenant list refuse the key %j", (key) => {
    expect(() => decodeCursor(forged({ a: at, k: key }), tenantCursorKey)).toThrowError(ValidationFailed);
  });

  it("of the member list take any user id, and refuse an empty, an overlong or a control-character key", () => {
    for (const key of ["user-1", "f:3c2e…:ldap", "ü".repeat(USER_ID_MAX_LENGTH)]) {
      expect(decodeCursor(forged({ a: at, k: key }), memberCursorKey)).toEqual({ at: new Date(at), key });
    }
    for (const key of ["", "x".repeat(USER_ID_MAX_LENGTH + 1), "user\u0000", "line\nbreak", "del\u007f"]) {
      expect(() => decodeCursor(forged({ a: at, k: key }), memberCursorKey), JSON.stringify(key)).toThrowError(ValidationFailed);
    }
  });
});

describe("GetMe", () => {
  it("shows no tenant or role to a user without a membership", async () => {
    const { useCases } = createCore();
    await expect(useCases.getMe.execute({ userId: "user-1", tokenTenantId: null, tokenRoles: [] })).resolves.toEqual({
      userId: "user-1",
      tenantId: null,
      role: null,
      tenantStatus: null,
      tokenTenantId: null,
      tokenNeedsRefresh: false,
      identityPending: false,
    });
  });

  it("says the identity provider is behind until the worker has reconciled the user", async () => {
    const core = createCore();
    const { tenant } = await core.useCases.createTenant.execute({ name: "Acme", slug: "acme", emailVerified: true, caller: caller("founder") });
    const me = () => core.useCases.getMe.execute({ userId: "founder", tokenTenantId: null, tokenRoles: [] });

    await expect(me()).resolves.toMatchObject({ identityPending: true });
    await core.identitySync.runOnce();
    await expect(me()).resolves.toMatchObject({ identityPending: false });
    expect(core.identity.roleOf(tenant.id, "founder")).toBe("tenant-admin");
  });

  it("asks for a token refresh right after a join, and no more once the token has caught up", async () => {
    const core = createCore();
    const { tenant } = await core.useCases.createTenant.execute({ name: "Acme", slug: "acme", emailVerified: true, caller: caller("founder") });
    const me = (tokenTenantId: string | null, tokenRoles: string[]) => core.useCases.getMe.execute({ userId: "founder", tokenTenantId, tokenRoles });

    await expect(me(null, [])).resolves.toMatchObject({ tenantId: tenant.id, role: "tenant-admin", tokenNeedsRefresh: true });
    await expect(me(tenant.id, ["trader"])).resolves.toMatchObject({ tokenNeedsRefresh: true });
    await expect(me(tenant.id, ["tenant-admin"])).resolves.toMatchObject({ tenantId: tenant.id, tokenNeedsRefresh: false });
  });

  it("shows nothing to a token without an organization when the user is in two tenants", async () => {
    const core = createCore();
    for (const slug of ["acme", "zenith"]) {
      await core.useCases.createTenant.execute({ name: slug, slug, emailVerified: true, caller: caller("founder") });
    }

    await expect(core.useCases.getMe.execute({ userId: "founder", tokenTenantId: null, tokenRoles: [] })).resolves.toMatchObject({
      tenantId: null,
      role: null,
      tokenNeedsRefresh: false,
    });
  });

  it("reads the membership role of a token, without platform-admin", () => {
    expect(tokenMembershipRole([])).toBeNull();
    expect(tokenMembershipRole(["platform-admin"])).toBeNull();
    expect(tokenMembershipRole(["platform-admin", "trader"])).toBe("trader");
    expect(tokenMembershipRole(["trader", "tenant-admin"])).toBe("tenant-admin");
  });
});

describe("CreateInvite and ListMembers", () => {
  it("issues invites for a tenant that exists", async () => {
    const core = createCore();
    const { tenant } = await core.useCases.createTenant.execute({ name: "Acme", slug: "acme", emailVerified: true, caller: caller() });
    const create = (fields: { tenantId?: string; maxUses?: number }) =>
      core.useCases.createInvite.execute({ tenantId: tenant.id, role: "trader", maxUses: 3, expiresInHours: 2, caller: caller(), ...fields });

    await expect(create({})).resolves.toMatchObject({ role: "trader", maxUses: 3, code: expect.any(String), expiresAt: new Date("2026-11-01T12:00:00.000Z") });
    await expect(create({ tenantId: "00000000-0000-7000-8000-00000000ffff" })).rejects.toMatchObject({ kind: "not_found", code: "tenant_not_found" });
    await expect(create({ maxUses: 1000 })).rejects.toMatchObject({ kind: "validation", fields: [{ field: "maxUses" }] });
  });

  it("lists members in the order they joined, a page at a time", async () => {
    const { useCases, clock } = createCore();
    const { tenant } = await useCases.createTenant.execute({ name: "Acme", slug: "acme", emailVerified: true, caller: caller("founder") });
    const invite = await useCases.createInvite.execute({ tenantId: tenant.id, role: "trader", maxUses: 10, expiresInHours: 5, caller: caller("founder") });
    // Joined in this order, but sorted the other way by id: the join time decides.
    for (const user of ["u-3", "u-2", "u-1"]) {
      clock.tick();
      await useCases.acceptInvite.execute({ code: invite.code, caller: caller(user) });
    }

    const first = await useCases.listMembers.execute({ tenantId: tenant.id, callerId: "founder", limit: 2 });
    const rest = await useCases.listMembers.execute({ tenantId: tenant.id, callerId: "founder", limit: 2, cursor: first.nextCursor ?? undefined });

    expect(first.items.map((member) => member.userId)).toEqual(["founder", "u-3"]);
    expect(rest).toMatchObject({ items: [{ userId: "u-2" }, { userId: "u-1" }], nextCursor: null });
    await expect(useCases.listMembers.execute({ tenantId: "00000000-0000-7000-8000-00000000ffff", callerId: "founder" })).rejects.toMatchObject({
      kind: "not_found",
      code: "tenant_not_found",
    });
  });
});

describe("MemoryStore", () => {
  const now = new Date("2026-11-01T10:00:00.000Z");
  const tenant = newTenant({ id: "t-1", name: "Acme", slug: "acme", createdBy: "admin", now });
  const member = (tenantId: string, role: "trader" | "tenant-admin" = "trader") => newMembership({ tenantId, userId: "u-1", role, now });

  it("rolls a failed transaction back completely", async () => {
    const store = new MemoryStore();
    await expect(
      store.transaction(async (repositories) => {
        await repositories.tenants.insert(tenant);
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(store.snapshot().tenants).toEqual([]);
  });

  it("keeps what commits and enforces its unique keys", async () => {
    const store = new MemoryStore();
    await store.transaction((repositories) => repositories.tenants.insert(tenant));
    await expect(store.transaction((repositories) => repositories.tenants.insert({ ...tenant, id: "t-2" }))).rejects.toMatchObject({ code: "slug_taken" });
    await store.transaction((repositories) => repositories.memberships.insert(member("t-1")));
    // One membership per user and tenant: the same pair twice is refused, the same user in a second tenant is not.
    await expect(store.transaction((repositories) => repositories.memberships.insert(member("t-1", "tenant-admin")))).rejects.toMatchObject({
      code: "already_member",
    });
    await store.transaction((repositories) => repositories.memberships.insert(member("t-2")));
    expect(store.snapshot()).toMatchObject({ tenants: [tenant], memberships: [member("t-1"), member("t-2")] });
    await expect(store.ping()).resolves.toBeUndefined();
  });

  it("refuses an invite code twice, and a use beyond the last or of an unknown invite", async () => {
    const core = createCore();
    const { tenant: acme } = await core.useCases.createTenant.execute({ name: "Acme", slug: "acme", emailVerified: true, caller: caller() });
    await core.useCases.createInvite.execute({ tenantId: acme.id, role: "trader", maxUses: 1, expiresInHours: 1, caller: caller() });
    const [invite] = core.store.snapshot().invites;
    if (!invite) throw new Error("the tenant has no invite");
    const { invites } = core.store.repositories;

    await expect(invites.insert({ ...invite, tenantId: acme.id })).rejects.toMatchObject({ code: "invite_exists" });
    await invites.incrementUses(invite.codeHash);
    await expect(invites.incrementUses(invite.codeHash)).rejects.toThrow("exceed max_uses");
    await expect(invites.incrementUses("0".repeat(64))).rejects.toMatchObject({ code: "invite_not_found" });
  });

  it("lists a user's memberships with their tenants and skips one whose tenant is missing", async () => {
    const store = new MemoryStore();
    await store.transaction(async (repositories) => {
      await repositories.tenants.insert(tenant);
      await repositories.memberships.insert(member("t-1"));
      await repositories.memberships.insert(member("t-gone"));
    });

    await expect(store.repositories.memberships.listByUser("u-1", 10, null)).resolves.toEqual([{ membership: member("t-1"), tenant }]);
  });

  it("keeps identity-sync versions like the table does: an old version neither finishes nor delays a newer one", async () => {
    const store = new MemoryStore();
    const enqueue = () => store.transaction((repositories) => repositories.identitySync.enqueue("member", "u-1", now));
    const lease = new Date(now.getTime() + 60_000);
    const row = () => store.snapshot().identitySync[0];
    const claim = async (at = now) => {
      const [item] = await store.claimIdentitySync(5, lease, at);
      if (item === undefined) throw new Error("nothing was due");
      return item;
    };

    await enqueue();
    const first = await claim();
    await enqueue();
    expect(row()).toMatchObject({ version: 2, leaseUntil: lease });

    await store.completeIdentitySync(first);
    expect(row()).toMatchObject({ version: 2, leaseUntil: null });
    const second = await claim();
    await enqueue();
    await store.failIdentitySync(second, "of an old version", lease);
    expect(row()).toMatchObject({ version: 3, leaseUntil: null, attempts: 0, lastError: null, dueAt: now });

    await store.failIdentitySync(await claim(), "down", lease);
    expect(row()).toMatchObject({ attempts: 1, lastError: "down", dueAt: lease });
    const last = await claim(lease);
    await store.completeIdentitySync(last);
    expect(store.snapshot().identitySync).toEqual([]);

    // Late calls for a key that is gone change nothing, also once it is back.
    await store.failIdentitySync(last, "late", lease);
    await store.completeIdentitySync(last);
    await enqueue();
    await store.completeIdentitySync(last);
    expect(row()).toMatchObject({ version: 4, leaseToken: null, attempts: 0 });
  });

  it("takes nothing from a worker whose item was claimed again", async () => {
    const store = new MemoryStore();
    await store.transaction((repositories) => repositories.identitySync.enqueue("member", "u-1", now));
    const lease = (seconds: number) => new Date(now.getTime() + seconds * 1000);
    const [late] = await store.claimIdentitySync(1, lease(60), now);
    const [current] = await store.claimIdentitySync(1, lease(120), lease(60));
    if (late === undefined || current === undefined) throw new Error("the item was not claimed twice");
    expect([late.leaseToken, current.leaseToken]).toEqual([1, 2]);
    const taken = store.snapshot();

    await expect(store.failIdentitySync(late, "late", lease(500))).resolves.toBe(false);
    await expect(store.completeIdentitySync(late)).resolves.toBe(false);

    expect(store.snapshot()).toEqual(taken);
    await expect(store.completeIdentitySync(current)).resolves.toBe(true);
    expect(store.snapshot().identitySync).toEqual([]);
  });

  it("keeps a claim made while a transaction runs, instead of losing it to the commit", async () => {
    const store = new MemoryStore();
    const lease = new Date(now.getTime() + 1000);
    await store.transaction((repositories) => repositories.identitySync.enqueue("member", "u-1", now));
    let claim: Promise<unknown> = Promise.resolve();

    await store.transaction(async (repositories) => {
      claim = store.claimIdentitySync(5, lease, now);
      await repositories.tenants.insert(tenant);
    });
    await claim;

    expect(store.snapshot().identitySync[0]?.leaseUntil).toEqual(lease);
  });

  it("runs transactions one after the other", async () => {
    const store = new MemoryStore();
    const order: string[] = [];
    await Promise.all([
      store.transaction(async () => {
        order.push("first starts");
        await new Promise((resolve) => setTimeout(resolve, 10));
        order.push("first ends");
      }),
      store.transaction(() => {
        order.push("second");
        return Promise.resolve();
      }),
    ]);
    expect(order).toEqual(["first starts", "first ends", "second"]);
  });
});
