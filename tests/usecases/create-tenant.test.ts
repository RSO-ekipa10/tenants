import { describe, expect, it } from "vitest";
import { hashInviteCode } from "../../src/domain/invite.js";
import { CreateTenant } from "../../src/usecases/create-tenant.js";
import { Conflict, ValidationFailed } from "../../src/usecases/errors.js";
import { caller, createCore, storeFailingAtCommit } from "../support/harness.js";

const EMPTY = { tenants: [], memberships: [], invites: [], outbox: [], identitySync: [] };

describe("CreateTenant", () => {
  it("stores the tenant, a one-time admin invite, TenantCreated and its identity-sync item together", async () => {
    const { useCases, store } = createCore();

    const { tenant, adminInvite } = await useCases.createTenant.execute({ name: "Acme", slug: "acme", caller: caller("platform-1") });

    expect(tenant).toMatchObject({ name: "Acme", slug: "acme", status: "active", createdBy: "platform-1" });
    // 168 hours of the harness.
    expect(adminInvite).toMatchObject({ role: "tenant-admin", maxUses: 1, expiresAt: new Date("2026-11-08T10:00:00.000Z") });

    const state = store.snapshot();
    expect(state.tenants).toEqual([tenant]);
    expect(state.invites).toEqual([
      expect.objectContaining({ codeHash: hashInviteCode(adminInvite.code), tenantId: tenant.id, role: "tenant-admin", maxUses: 1, uses: 0 }),
    ]);
    expect(JSON.stringify(state)).not.toContain(adminInvite.code);
    expect(state.outbox).toEqual([
      expect.objectContaining({
        aggregateId: tenant.id,
        subject: `chance.tenants.TenantCreated.${tenant.id}`,
        type: "si.chance.tenants.TenantCreated.v1",
        publishedAt: null,
        attempts: 0,
        lastError: null,
      }),
    ]);
    expect(state.outbox[0]?.payload).toMatchObject({
      tenantid: tenant.id,
      correlationid: "corr-1",
      causationid: "req-1",
      data: { tenantId: tenant.id, name: "Acme", slug: "acme" },
    });
    expect(state.identitySync).toEqual([
      expect.objectContaining({ key: `tenant/${tenant.id}`, kind: "tenant", target: tenant.id, dueAt: tenant.createdAt, leaseUntil: null, attempts: 0 }),
    ]);
  });

  it("refuses a slug that is taken and changes nothing", async () => {
    const { useCases, store } = createCore();
    await useCases.createTenant.execute({ name: "Acme", slug: "acme", caller: caller() });
    const before = store.snapshot();

    await expect(useCases.createTenant.execute({ name: "Other", slug: "acme", caller: caller() })).rejects.toMatchObject({
      kind: "conflict",
      code: "slug_taken",
    });
    expect(store.snapshot()).toEqual(before);
  });

  it("leaves nothing of the loser when another request takes the slug after the check", async () => {
    const { useCases, store } = createCore();
    const { tenants } = store.repositories;
    const findBySlug = tenants.findBySlug.bind(tenants);
    let raced = false;
    tenants.findBySlug = async (slug) => {
      if (raced) return findBySlug(slug);
      raced = true;
      await useCases.createTenant.execute({ name: "Winner", slug, caller: caller() });
      return null;
    };

    await expect(useCases.createTenant.execute({ name: "Loser", slug: "race", caller: caller() })).rejects.toBeInstanceOf(Conflict);

    const state = store.snapshot();
    expect(state.tenants.map((tenant) => tenant.name)).toEqual(["Winner"]);
    expect(state.invites).toHaveLength(1);
    expect(state.outbox).toHaveLength(1);
    expect(state.identitySync).toHaveLength(1);
  });

  it("writes nothing when the transaction fails", async () => {
    const core = createCore();
    const create = new CreateTenant({ ...core.deps, store: storeFailingAtCommit(core.store) }, 168);

    await expect(create.execute({ name: "Acme", slug: "acme", caller: caller() })).rejects.toThrow("database is down");
    expect(core.store.snapshot()).toEqual(EMPTY);
  });

  it("reports a bad slug or name as a validation error of that field", async () => {
    const { useCases, store } = createCore();

    await expect(useCases.createTenant.execute({ name: "Acme", slug: "-acme-", caller: caller() })).rejects.toBeInstanceOf(ValidationFailed);
    await expect(useCases.createTenant.execute({ name: "  ", slug: "acme", caller: caller() })).rejects.toMatchObject({
      kind: "validation",
      fields: [expect.objectContaining({ field: "name" })],
    });
    expect(store.snapshot()).toEqual(EMPTY);
  });

  it("uses the admin invite lifetime it is given", async () => {
    const core = createCore();
    const create = new CreateTenant(core.deps, 2);

    const { adminInvite } = await create.execute({ name: "Acme", slug: "acme", caller: caller() });

    expect(adminInvite.expiresAt).toEqual(new Date("2026-11-01T12:00:00.000Z"));
  });
});
