import { describe, expect, it } from "vitest";
import { caller, createCore, storeFailingAtCommit } from "../support/harness.js";
import { shareToken } from "../support/fake-markets.js";
import { SuspendTenant } from "../../src/usecases/tenant-status.js";

const MARKET = "018f3c1e-7a00-7000-8000-0000000000bb";

/** Acme with its founder as tenant admin, a trader, an unused invite and a share link; the outbox emptied. */
async function acme() {
  const core = createCore();
  const { useCases } = core;
  const { tenant } = await useCases.createTenant.execute({ name: "Acme", slug: "acme", emailVerified: true, caller: caller("founder") });
  const first = await useCases.createInvite.execute({ tenantId: tenant.id, role: "trader", maxUses: 5, expiresInHours: 24, caller: caller("founder") });
  await useCases.acceptInvite.execute({ code: first.code, caller: caller("trader-1") });
  core.markets.links.set(shareToken(1), { linkType: "everyone", tenantId: tenant.id, marketId: MARKET });
  core.clock.tick();
  const suspend = (reason = "Spam") => useCases.suspendTenant.execute({ tenantId: tenant.id, reason, caller: caller("platform-1", 5) });
  const reactivate = () => useCases.reactivateTenant.execute({ tenantId: tenant.id, caller: caller("platform-1", 6) });
  const statusEvents = () => core.store.snapshot().outbox.filter((row) => /Tenant(Suspended|Reactivated)/.test(row.type));
  return { ...core, tenant, invite: first, suspend, reactivate, statusEvents };
}

describe("SuspendTenant and ReactivateTenant", () => {
  it("suspend with the reason, write TenantSuspended with the next version and queue the organization", async () => {
    const { suspend, store, tenant, clock, statusEvents } = await acme();

    const suspended = await suspend("  Spam wave  ");

    expect(suspended).toMatchObject({ status: "suspended", statusVersion: 1, suspendedReason: "Spam wave", suspendedAt: clock.now() });
    expect(store.snapshot().tenants).toEqual([suspended]);
    expect(statusEvents()).toEqual([expect.objectContaining({ aggregateId: tenant.id, subject: `chance.tenants.TenantSuspended.${tenant.id}` })]);
    expect(statusEvents()[0]?.payload).toMatchObject({
      correlationid: "corr-5",
      data: { tenantId: tenant.id, reason: "Spam wave", statusVersion: 1, suspendedAt: clock.now().toISOString() },
    });
    expect(store.snapshot().identitySync).toContainEqual(expect.objectContaining({ key: `tenant/${tenant.id}`, kind: "tenant" }));
  });

  it("change nothing and write no event when the tenant is in that state already", async () => {
    const { suspend, reactivate, statusEvents } = await acme();

    await expect(reactivate()).resolves.toMatchObject({ status: "active", statusVersion: 0 });
    await suspend();
    await expect(suspend("Other reason")).resolves.toMatchObject({ statusVersion: 1, suspendedReason: "Spam" });
    expect(statusEvents()).toHaveLength(1);

    await expect(reactivate()).resolves.toMatchObject({ status: "active", statusVersion: 2, suspendedAt: null, suspendedReason: null });
    await reactivate();
    expect(statusEvents().map((row) => row.type)).toEqual(["si.chance.tenants.TenantSuspended.v1", "si.chance.tenants.TenantReactivated.v1"]);
    expect(statusEvents()[1]?.payload).toMatchObject({ data: { statusVersion: 2 } });
  });

  it("answer 404 for an unknown tenant and 400 for an empty reason, writing nothing", async () => {
    const core = await acme();
    const before = core.store.snapshot();

    await expect(
      core.useCases.suspendTenant.execute({ tenantId: "00000000-0000-7000-8000-0000000000ff", reason: "x", caller: caller() }),
    ).rejects.toMatchObject({ kind: "not_found", code: "tenant_not_found" });
    await expect(core.useCases.reactivateTenant.execute({ tenantId: "00000000-0000-7000-8000-0000000000ff", caller: caller() })).rejects.toMatchObject({
      code: "tenant_not_found",
    });
    await expect(core.suspend("   ")).rejects.toMatchObject({ kind: "validation", fields: [expect.objectContaining({ field: "reason" })] });
    expect(core.store.snapshot()).toEqual(before);
  });

  it("write nothing when the transaction fails", async () => {
    const core = await acme();
    const before = core.store.snapshot();
    const suspend = new SuspendTenant({ ...core.deps, store: storeFailingAtCommit(core.store) });

    await expect(suspend.execute({ tenantId: core.tenant.id, reason: "Spam", caller: caller() })).rejects.toThrow("database is down");
    expect(core.store.snapshot()).toEqual(before);
  });
});

describe("a suspended tenant", () => {
  it("refuses new invites, joins, share joins and role changes with tenant_suspended, and writes nothing", async () => {
    const { suspend, useCases, tenant, invite, store } = await acme();
    await suspend();
    const before = store.snapshot();
    const refused = { kind: "forbidden", code: "tenant_suspended" };

    await expect(useCases.createInvite.execute({ tenantId: tenant.id, role: "trader", maxUses: 1, expiresInHours: 1, caller: caller("founder") })).rejects.toMatchObject(refused);
    // Someone who would join is no member: told the organization takes nobody new, not what members may still do.
    const joinRefused = { ...refused, message: expect.stringMatching(/takes no new members until it is reactivated$/) };
    await expect(useCases.acceptInvite.execute({ code: invite.code, caller: caller("newcomer") })).rejects.toMatchObject(joinRefused);
    await expect(useCases.shareJoin.execute({ token: shareToken(1), email: null, emailVerified: false, caller: caller("visitor") })).rejects.toMatchObject(joinRefused);
    await expect(useCases.changeMemberRole.execute({ tenantId: tenant.id, userId: "trader-1", role: "tenant-admin", caller: caller("founder") })).rejects.toMatchObject(refused);
    expect(store.snapshot()).toEqual(before);
  });

  it("still gives members their membership back and lets the admin read the members", async () => {
    const { suspend, useCases, tenant, invite } = await acme();
    await suspend();

    await expect(useCases.acceptInvite.execute({ code: invite.code, caller: caller("trader-1") })).resolves.toEqual({ tenantId: tenant.id, role: "trader" });
    await expect(useCases.listMembers.execute({ tenantId: tenant.id, callerId: "founder" })).resolves.toMatchObject({ items: [{ userId: "founder" }, { userId: "trader-1" }] });
  });

  it("works again once reactivated", async () => {
    const { suspend, reactivate, useCases, invite } = await acme();
    await suspend();
    await reactivate();

    await expect(useCases.acceptInvite.execute({ code: invite.code, caller: caller("newcomer") })).resolves.toMatchObject({ role: "trader" });
  });
});

describe("what the platform admin and the members see", () => {
  it("lists the tenants with their member counts, or only those of one status", async () => {
    const { useCases, suspend, tenant } = await acme();
    const { tenant: other } = await useCases.createTenant.execute({ name: "Other", slug: "other", emailVerified: true, caller: caller("solo") });
    await suspend();

    const all = await useCases.listTenants.execute({});
    expect(all.items.map(({ tenant: row, memberCount }) => [row.slug, row.status, memberCount])).toEqual([
      ["acme", "suspended", 2],
      ["other", "active", 1],
    ]);
    await expect(useCases.listTenants.execute({ status: "active" })).resolves.toMatchObject({ items: [{ tenant: { id: other.id } }] });
    await expect(useCases.listTenants.execute({ status: "suspended" })).resolves.toMatchObject({ items: [{ tenant: { id: tenant.id } }] });
  });

  it("lists the members of one role, and shows the tenant's status in /v1/me and in the organizations", async () => {
    const { useCases, suspend, tenant } = await acme();
    await suspend();

    await expect(useCases.listMembers.execute({ tenantId: tenant.id, callerId: "founder", role: "tenant-admin" })).resolves.toMatchObject({ items: [{ userId: "founder" }] });
    await expect(useCases.listMembers.execute({ tenantId: tenant.id, callerId: "founder", role: "trader" })).resolves.toMatchObject({ items: [{ userId: "trader-1" }] });
    await expect(useCases.getMe.execute({ userId: "trader-1", tokenTenantId: tenant.id, tokenRoles: ["trader"] })).resolves.toMatchObject({
      tenantStatus: "suspended",
    });
    await expect(useCases.listMyOrganizations.execute({ userId: "trader-1" })).resolves.toMatchObject({ items: [{ status: "suspended" }] });
  });
});
