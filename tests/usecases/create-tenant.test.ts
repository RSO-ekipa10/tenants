import { describe, expect, it } from "vitest";
import { CreateTenant } from "../../src/usecases/create-tenant.js";
import { newTenant, suspendTenant } from "../../src/domain/tenant.js";
import { Conflict, ValidationFailed } from "../../src/usecases/errors.js";
import { TEST_LIMITS, caller, createCore, storeFailingAtCommit } from "../support/harness.js";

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
    const create = new CreateTenant({ ...core.deps, store: storeFailingAtCommit(core.store) }, TEST_LIMITS);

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

  describe("limits", () => {
    const limits = { perUserMax: 2, perHourMax: 3, open: true };
    const create = (core: ReturnType<typeof createCore>, slug: string, userId: string) =>
      core.useCases.createTenant.execute({ name: slug, slug, emailVerified: true, caller: caller(userId) });

    it("answers a paused creation 503 with Retry-After, after the address check, and writes nothing", async () => {
      const core = createCore({ ...limits, open: false });

      await expect(core.useCases.createTenant.execute({ name: "Acme", slug: "acme", emailVerified: false, caller: caller() })).rejects.toMatchObject({
        code: "email_not_verified",
      });
      await expect(create(core, "acme", "u1")).rejects.toMatchObject({ kind: "unavailable", code: "tenant_creation_paused", retryAfterSeconds: 300 });
      expect(core.store.snapshot()).toEqual(EMPTY);
    });

    it("refuses the fourth creation of the hour across all users until the oldest is an hour old", async () => {
      const core = createCore(limits);
      await create(core, "one", "u1");
      core.clock.advanceMs(10 * 60_000);
      await create(core, "two", "u2");
      await create(core, "three", "u3");
      core.clock.advanceMs(20 * 60_000);
      const before = core.store.snapshot();

      await expect(create(core, "four", "u4")).rejects.toMatchObject({ kind: "too_many", code: "tenant_creation_busy", retryAfterSeconds: 30 * 60 });
      expect(core.store.snapshot()).toEqual(before);

      core.clock.advanceMs(30 * 60_000);
      await expect(create(core, "four", "u4")).resolves.toMatchObject({ tenant: { slug: "four" } });
    });

    it("refuses a user's creation beyond the limit with the limit in the error, and counts suspended tenants too", async () => {
      const core = createCore(limits);
      await create(core, "one", "u1");
      const suspended = suspendTenant(newTenant({ id: core.ids.newId(), name: "Old", slug: "old", createdBy: "u1", now: core.clock.now() }), "Spam", core.clock.now());
      if (suspended === null) throw new Error("not suspended");
      await core.store.transaction((repositories) => repositories.tenants.insert(suspended));

      await expect(create(core, "two", "u1")).rejects.toMatchObject({ kind: "conflict", code: "tenant_limit_reached", extensions: { limit: 2 } });
      await expect(create(core, "two", "u2")).resolves.toMatchObject({ tenant: { createdBy: "u2" } });
    });

    it("counts again under the creator's lock, so a request that passed the first count still stops at the limit", async () => {
      const core = createCore(limits);
      await create(core, "one", "u1");
      await create(core, "two", "u1");
      const before = core.store.snapshot();
      // As if the other request of this user had not committed yet when this one counted outside the transaction.
      core.store.repositories.tenants.countCreatedBy = () => Promise.resolve(0);

      await expect(create(core, "three", "u1")).rejects.toMatchObject({ code: "tenant_limit_reached" });
      expect(core.store.snapshot()).toEqual(before);
    });

    it("answers a reserved slug like a taken one", async () => {
      const core = createCore(limits);

      for (const slug of ["admin", "www", "chance"]) {
        await expect(create(core, slug, "u1")).rejects.toMatchObject({ kind: "conflict", code: "slug_taken" });
      }
      expect(core.store.snapshot()).toEqual(EMPTY);
    });
  });
});
