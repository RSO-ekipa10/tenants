import { describe, expect, it } from "vitest";
import type { Role } from "../../src/domain/role.js";
import { CreateInvite } from "../../src/usecases/create-invite.js";
import { caller, createCore } from "../support/harness.js";

/** Acme with its founder "admin-1" as tenant admin, and invites issued a millisecond after one another. */
async function acme() {
  const core = createCore();
  const { useCases, clock } = core;
  const { tenant } = await useCases.createTenant.execute({ name: "Acme", slug: "acme", emailVerified: true, caller: caller("admin-1") });
  const issue = (invite: { role?: Role; maxUses?: number; expiresInHours?: number } = {}) => {
    clock.tick();
    return useCases.createInvite.execute({ tenantId: tenant.id, role: "trader", maxUses: 1, expiresInHours: 24, caller: caller("admin-1"), ...invite });
  };
  const list = (callerId = "admin-1") => useCases.listInvites.execute({ tenantId: tenant.id, callerId });
  const revoke = (inviteId: string, by = "admin-1", tenantId = tenant.id) => useCases.revokeInvite.execute({ tenantId, inviteId, callerId: by });
  return { ...core, tenant, issue, list, revoke };
}

describe("CreateInvite", () => {
  it("makes no more than the hour allows, so that a demotion never has to delete millions", async () => {
    const { deps, store, clock, tenant, useCases, revoke } = await acme();
    const invites = new CreateInvite(deps, 2);
    const issue = (tenantId = tenant.id, by = "admin-1") => invites.execute({ tenantId, role: "tenant-admin", maxUses: 1, expiresInHours: 1, caller: caller(by) });
    const first = await issue();
    clock.advanceMs(20 * 60_000);
    await issue();
    const before = store.snapshot();

    await expect(issue()).rejects.toMatchObject({ kind: "too_many", code: "invite_creation_busy", retryAfterSeconds: 2400 });

    expect(store.snapshot()).toEqual(before);
    const { tenant: other } = await useCases.createTenant.execute({ name: "Other", slug: "other", emailVerified: true, caller: caller("admin-2") });
    await expect(issue(other.id, "admin-2")).resolves.toMatchObject({ role: "tenant-admin" });
    // One revoked is one less to delete, so it makes room.
    await revoke(first.id);
    await issue();
    await expect(issue()).rejects.toMatchObject({ code: "invite_creation_busy", retryAfterSeconds: 3600 });
    clock.advanceHours(1);
    await expect(issue()).resolves.toMatchObject({ role: "tenant-admin" });
  });
});

describe("ListInvites", () => {
  it("shows who made which open invite when, oldest first, and leaves out the used-up and the expired ones", async () => {
    const { useCases, clock, issue, list } = await acme();
    const kept = await issue({ role: "tenant-admin", maxUses: 3 });
    const createdAt = clock.now();
    const usedUp = await issue();
    await issue({ expiresInHours: 1 });
    const newest = await issue();
    await useCases.acceptInvite.execute({ code: kept.code, caller: caller("user-1") });
    await useCases.acceptInvite.execute({ code: usedUp.code, caller: caller("user-2") });
    clock.advanceHours(1);

    const { items, nextCursor } = await list();

    expect(items).toEqual([
      { id: kept.id, role: "tenant-admin", usesLeft: 2, expiresAt: kept.expiresAt, createdBy: "admin-1", createdAt },
      expect.objectContaining({ id: newest.id }),
    ]);
    expect(nextCursor).toBeNull();
  });

  it("is for the tenant's admins as the memberships have them", async () => {
    const { useCases, issue, list } = await acme();
    await useCases.acceptInvite.execute({ code: (await issue()).code, caller: caller("trader-1") });

    for (const nobody of ["trader-1", "outsider"]) await expect(list(nobody), nobody).rejects.toMatchObject({ kind: "forbidden", code: "forbidden" });
    await expect(useCases.listInvites.execute({ tenantId: "00000000-0000-7000-8000-000000000404", callerId: "admin-1" })).rejects.toMatchObject({
      kind: "not_found",
      code: "tenant_not_found",
    });
  });
});

describe("RevokeInvite", () => {
  it("ends the invite at once, whatever uses it had left, and does nothing the second time", async () => {
    const { useCases, store, issue, list, revoke } = await acme();
    const invite = await issue({ maxUses: 5 });
    const other = await issue();
    await useCases.acceptInvite.execute({ code: invite.code, caller: caller("user-1") });

    await revoke(invite.id);

    expect((await list()).items.map(({ id }) => id)).toEqual([other.id]);
    await expect(useCases.acceptInvite.execute({ code: invite.code, caller: caller("user-2") })).rejects.toMatchObject({ code: "invite_not_found" });
    const before = store.snapshot();
    await revoke(invite.id);
    expect(store.snapshot()).toEqual(before);
  });

  it("works in a suspended organization, whose codes would work again after the reactivation", async () => {
    const { useCases, tenant, issue, list, revoke } = await acme();
    const invite = await issue();
    await useCases.suspendTenant.execute({ tenantId: tenant.id, reason: "Spam", caller: caller("platform-1") });

    expect((await list()).items).toHaveLength(1);
    await revoke(invite.id);

    expect((await list()).items).toEqual([]);
  });

  it("refuses whoever is no admin of the tenant, and touches no invite of another one", async () => {
    const core = await acme();
    const { useCases, store, issue, revoke } = core;
    const invite = await issue({ maxUses: 5 });
    await useCases.acceptInvite.execute({ code: invite.code, caller: caller("trader-1") });
    const other = await useCases.createTenant.execute({ name: "Other", slug: "other", emailVerified: true, caller: caller("admin-2") });
    const before = store.snapshot();

    await expect(revoke(invite.id, "trader-1")).rejects.toMatchObject({ kind: "forbidden", code: "forbidden" });
    await expect(revoke(invite.id, "admin-2")).rejects.toMatchObject({ kind: "forbidden" });
    await revoke(invite.id, "admin-2", other.tenant.id);
    await expect(revoke(invite.id, "admin-1", "00000000-0000-7000-8000-000000000404")).rejects.toMatchObject({ code: "tenant_not_found" });

    expect(store.snapshot()).toEqual(before);
  });
});
