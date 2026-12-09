import { describe, expect, it } from "vitest";
import { CreateTenant } from "../../src/usecases/create-tenant.js";
import { Conflict, ValidationFailed } from "../../src/usecases/errors.js";
import { caller, createCore, storeFailingAtCommit } from "../support/harness.js";

const EMPTY = { tenants: [], memberships: [], invites: [], outbox: [], identitySync: [] };

describe("CreateTenant", () => {
  it("stores the tenant, its creator as tenant admin, both events and both identity-sync items together", async () => {
    const { useCases, store } = createCore();

    const { tenant, membership } = await useCases.createTenant.execute({ name: "Acme", slug: "acme", emailVerified: true, caller: caller("founder") });

    expect(tenant).toMatchObject({ name: "Acme", slug: "acme", status: "active", createdBy: "founder" });
    expect(membership).toEqual({ tenantId: tenant.id, userId: "founder", role: "tenant-admin", joinedAt: tenant.createdAt, updatedAt: tenant.createdAt });

    const state = store.snapshot();
    expect(state.tenants).toEqual([tenant]);
    expect(state.memberships).toEqual([membership]);
    expect(state.invites).toEqual([]);
    expect(state.outbox.map(({ subject, aggregateId }) => ({ subject, aggregateId }))).toEqual([
      { subject: `chance.tenants.TenantCreated.${tenant.id}`, aggregateId: tenant.id },
      { subject: `chance.tenants.MemberJoined.${tenant.id}`, aggregateId: "founder" },
    ]);
    expect(state.outbox[0]?.payload).toMatchObject({
      type: "si.chance.tenants.TenantCreated.v1",
      tenantid: tenant.id,
      correlationid: "corr-1",
      causationid: "req-1",
      data: { tenantId: tenant.id, name: "Acme", slug: "acme" },
    });
    expect(state.outbox[1]?.payload).toMatchObject({
      type: "si.chance.tenants.MemberJoined.v1",
      data: { tenantId: tenant.id, userId: "founder", role: "tenant-admin", via: "created" },
    });
    expect(state.outbox[0]?.id).not.toEqual(state.outbox[1]?.id);
    expect(state.identitySync).toEqual([
      expect.objectContaining({ key: `tenant/${tenant.id}`, kind: "tenant", target: tenant.id, leaseUntil: null, attempts: 0 }),
      expect.objectContaining({ key: "member/founder", kind: "member", target: "founder", leaseUntil: null, attempts: 0 }),
    ]);
  });

  it("gives the creator the organization in the identity provider once the worker ran", async () => {
    const { useCases, identity, identitySync } = createCore();
    const { tenant } = await useCases.createTenant.execute({ name: "Acme", slug: "acme", emailVerified: true, caller: caller("founder") });

    await identitySync.runOnce();

    expect(identity.roleOf(tenant.id, "founder")).toBe("tenant-admin");
  });

  it("refuses a caller whose e-mail address is not verified and writes nothing", async () => {
    const { useCases, store } = createCore();

    await expect(useCases.createTenant.execute({ name: "Acme", slug: "acme", emailVerified: false, caller: caller() })).rejects.toMatchObject({
      kind: "forbidden",
      code: "email_not_verified",
    });
    expect(store.snapshot()).toEqual(EMPTY);
  });

  it("refuses a slug that is taken and changes nothing", async () => {
    const { useCases, store } = createCore();
    await useCases.createTenant.execute({ name: "Acme", slug: "acme", emailVerified: true, caller: caller() });
    const before = store.snapshot();

    await expect(useCases.createTenant.execute({ name: "Other", slug: "acme", emailVerified: true, caller: caller("other") })).rejects.toMatchObject({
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
      await useCases.createTenant.execute({ name: "Winner", slug, emailVerified: true, caller: caller("winner") });
      return null;
    };

    await expect(useCases.createTenant.execute({ name: "Loser", slug: "race", emailVerified: true, caller: caller("loser") })).rejects.toBeInstanceOf(Conflict);

    const state = store.snapshot();
    expect(state.tenants.map((tenant) => tenant.name)).toEqual(["Winner"]);
    expect(state.memberships.map((membership) => membership.userId)).toEqual(["winner"]);
    expect(state.outbox).toHaveLength(2);
    expect(state.identitySync.map((item) => item.key)).not.toContain("member/loser");
  });

  it("writes nothing when the transaction fails", async () => {
    const core = createCore();
    const create = new CreateTenant({ ...core.deps, store: storeFailingAtCommit(core.store) });

    await expect(create.execute({ name: "Acme", slug: "acme", emailVerified: true, caller: caller() })).rejects.toThrow("database is down");
    expect(core.store.snapshot()).toEqual(EMPTY);
  });

  it("reports a bad slug or name as a validation error of that field", async () => {
    const { useCases, store } = createCore();

    await expect(useCases.createTenant.execute({ name: "Acme", slug: "-acme-", emailVerified: true, caller: caller() })).rejects.toBeInstanceOf(ValidationFailed);
    await expect(useCases.createTenant.execute({ name: "  ", slug: "acme", emailVerified: true, caller: caller() })).rejects.toMatchObject({
      kind: "validation",
      fields: [expect.objectContaining({ field: "name" })],
    });
    expect(store.snapshot()).toEqual(EMPTY);
  });
});
